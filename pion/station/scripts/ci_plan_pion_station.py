#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-station.yml`.

Given newline-separated (or `--nul`) changed repo-relative paths on stdin, emits
`key=true|false` lines for `GITHUB_OUTPUT`:

  run_pion_station_unit  pion/station fmt, check, and unit tests
  run_pion_base_unit     pion/base unit tests
  run_pion_unit          run_pion_station_unit || run_pion_base_unit
  run_build_linux        build-linux (C shims, stillfail-pion-linux-x64, readops harness, dedup contracts)
  gate_reader_parity     gate-reader-parity (pion/station-host/tests/e2e suites of stillfail-pion alone)
  any_gate               any gate_* job enabled

Modes:
  --all    Enable every key (workflow_dispatch, or git diff fallback).
  --main   Incremental planning on `main` push against latest green `main` run (fail-open to all).
  (branch) Scope jobs to the `merge-base..HEAD` diff.

Which gates a JS/TS file outside `station/` feeds is derived from the repository,
never from hand-written path prefixes (which drift when shared files move): the
static relative import closure of every gate test routes to that test's gates.
Changed paths nothing reaches and no rule names (docs, other apps) do not widen
the plan.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import gzip
import http.client
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_REPO_ROOT = Path(__file__).resolve().parents[3]

GATE_JOB_TO_KEY = {
    "gate-reader-parity": "gate_reader_parity",
}

ALL_GATE_KEYS = tuple(GATE_JOB_TO_KEY.values())

ALL_OUTPUT_KEYS = (
    "run_pion_station_unit",
    "run_pion_base_unit",
    "run_pion_unit",
    "run_build_linux",
    "gate_reader_parity",
    "any_gate",
)

WORKFLOW_WIDE_EXACT = frozenset({
    ".github/workflows/pion-station.yml",
    "pion/station/scripts/ci_plan_pion_station.py",
})

PASSKEY_HOOK_PION = "pion/station-host/host_connects/src/chrome_screen_passkey_hook.pion"
PASSKEY_HOOK_TEST = "pion/station-host/tests/e2e/browser-passkey-hook-parity.test.ts"

MAIN_WORKFLOW_PATH = ".github/workflows/pion-station.yml"
MAIN_INCREMENTAL_MAX_AGE_S = 24 * 3600
MG_ANCESTOR_MAX_DEPTH = 12
PR_REUSE_BUDGET_S = 25.0
PR_REUSE_STEP_PROOF = "Exact PR head tree on main"
PR_REUSE_STEP_STATION_UNIT = "Pion station fmt, check, and unit tests"
PR_REUSE_STEP_BASE_UNIT = "Pion base fmt, check, and unit tests"
CACHE_WARM_PATHS = frozenset({
    "pion/station/TOOLCHAIN",
    "pion/station/pion.lock",
    ".github/workflows/pion-station.yml",
})
PR_REUSE_JOB_KEYS = (
    ("run_build_linux", "build-linux"),
    ("gate_reader_parity", "gate-reader-parity"),
)

BUILD_AND_GATES_EXACT = frozenset({
    "client/Cargo.toml",
    "client/Cargo.lock",
    "scripts/native.ts",
    "scripts/wait-shell.sh",
    "scripts/acquire-pipeline-natives.sh",
})

BUILD_AND_GATES_PREFIXES = (
    "client/shell/",
)

# Wasm and vendored assets gate tests load by path (`readFileSync`,
# `WebAssembly.compile`), not by an import statement the closure sees.
NON_IMPORT_ASSET_PREFIXES = (
    "vendor/",
    "pion/rules/js/",
)

SHARED_STATION_TEST_EXACT = frozenset({
    "package.json",
    "pnpm-lock.yaml",
    "station/package.json",
    "station/pnpm-lock.yaml",
})

DOC_FILENAMES = frozenset({"README.md", "AGENTS.md", "CLAUDE.md"})

# Paths routed by their own rules below (all gates), never by the import map.
IMPORT_MAP_EXEMPT_PREFIXES = (
    "station/",
    "pion/station-host/tests/e2e/",
)

# Prefixes that never participate in the JS/TS gate import map; used to skip disk traversal on unrelated PRs.
_LAZY_SKIP_PREFIXES = (
    "pion/ui/",
    "pion/app/",
    "pion/client-core/",
    "docs/",
)

# Files whose import statements are read.
SOURCE_SUFFIXES = frozenset({".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"})
# Tried, in order, for a specifier without a suffix.
RESOLVE_SUFFIXES = (".ts", ".mts", ".cts", ".tsx", ".mjs", ".js", ".cjs", ".json")
RESOLVE_INDEXES = ("index.ts", "index.mts", "index.mjs", "index.js")
# A specifier ending otherwise (`./x.test`, `./x.config`) has no suffix of its own yet.
_KNOWN_SUFFIXES = SOURCE_SUFFIXES | frozenset(RESOLVE_SUFFIXES)
# TypeScript ESM: a `.js` specifier names the `.ts` source beside it.
TS_SUFFIX_REMAP = {
    ".js": (".ts", ".tsx"),
    ".mjs": (".mts",),
    ".cjs": (".cts",),
}
# Recorded for a specifier nothing on disk answers (a deleted file still imported).
UNRESOLVED_SUFFIXES = (".ts", ".tsx", ".mts", ".cts")

# A quoted relative specifier, then what loads it is read from the text right before (and,
# for `new URL`, after) it: one scan for quotes instead of one per statement form.
_RELATIVE_SPEC_RE = re.compile(r"""(['"`])(\.{1,2}(?:/[^'"`\n]*)?)\1""")
_SPEC_LOOKBEHIND = 64
_SPEC_LOADER_RE = re.compile(
    r"""(?:"""
    # import/export ... from './x' (multi-line, `import type`, `export *`)
    r"""\bfrom"""
    # import './x'
    r"""|\bimport"""
    # import('./x'), require('./x'), require.resolve('./x')
    r"""|\b(?:import|require(?:\.resolve)?)\s*\("""
    # new URL('./x', import.meta.url), checked after by _URL_BASE_RE
    r"""|(?P<url>\bnew\s+URL\s*\()"""
    r""")\s*\Z"""
)
_URL_BASE_RE = re.compile(r"""\s*,\s*import\.meta\.url\b""")


def import_specs(text: str) -> list[str]:
    """Relative specifiers `text` loads by import, export, import(), require() or new URL(_, import.meta.url)."""
    specs: list[str] = []
    for m in _RELATIVE_SPEC_RE.finditer(text):
        start = m.start()
        loader = _SPEC_LOADER_RE.search(text[max(0, start - _SPEC_LOOKBEHIND):start])
        if loader is None:
            continue
        if loader.group("url") is not None and _URL_BASE_RE.match(text, m.end()) is None:
            continue
        specs.append(m.group(2))
    return specs


def _normalize_path(raw: str) -> str:
    p = raw.strip()
    while p.startswith("./"):
        p = p[2:]
    return p


def _is_pion_station_doc(p: str) -> bool:
    if not p.startswith("pion/station/"):
        return False
    if p.startswith("pion/station/docs/"):
        return True
    return p.rsplit("/", 1)[-1] in DOC_FILENAMES


def parse_workflow_gate_tests(workflow_text: str) -> dict[str, set[str]]:
    """Parse `.github/workflows/pion-station.yml` for the test files each gate job runs."""
    mapping: dict[str, set[str]] = {}
    current_key: str | None = None
    in_jobs = False
    for line in workflow_text.splitlines():
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue
        m_job = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
        if m_job:
            current_key = GATE_JOB_TO_KEY.get(m_job.group(1))
            continue
        if current_key is None:
            continue
        for test_path in re.findall(r"(?:station/test|pion/station-host/tests/e2e)/[A-Za-z0-9_.-]+\.test\.ts", line):
            mapping.setdefault(test_path, set()).add(current_key)
    return mapping


def _all_true() -> dict[str, bool]:
    return {k: True for k in ALL_OUTPUT_KEYS}


def _enable_all_gates(out: dict[str, bool]) -> None:
    for k in ALL_GATE_KEYS:
        out[k] = True


def _finalize(out: dict[str, bool]) -> dict[str, bool]:
    out["run_pion_unit"] = out["run_pion_station_unit"] or out["run_pion_base_unit"]
    out["any_gate"] = any(out[k] for k in ALL_GATE_KEYS)
    return out


def _repo_rel(abs_path: str, root: str) -> str | None:
    rel = os.path.relpath(abs_path, root)
    if rel == os.curdir or rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        return None
    return rel.replace(os.sep, "/")


def _resolve(from_file: Path, spec: str, repo_root: Path) -> tuple[Path | None, list[str]]:
    """Resolve a relative specifier: (file on disk, or None with the repo paths it could have named)."""
    spec = spec.split("?", 1)[0].split("#", 1)[0]
    root = os.path.normpath(str(repo_root))
    base = os.path.normpath(os.path.join(str(from_file.parent), spec))
    if _repo_rel(base, root) is None:
        return None, []
    indexes = [os.path.join(base, name) for name in RESOLVE_INDEXES]
    if spec in (".", "..") or spec.endswith("/"):
        # A directory: only its barrel.
        for cand in indexes:
            if os.path.isfile(cand):
                return Path(cand), []
        return None, [r for r in (_repo_rel(u, root) for u in indexes) if r is not None]
    stem, suffix = os.path.splitext(base)
    candidates = [base]
    if suffix not in _KNOWN_SUFFIXES:
        candidates += [base + ext for ext in RESOLVE_SUFFIXES]
        candidates += indexes
    if suffix in TS_SUFFIX_REMAP:
        candidates += [stem + ext for ext in TS_SUFFIX_REMAP[suffix]]
    for cand in candidates:
        if os.path.isfile(cand):
            return Path(cand), []
    unresolved = [base]
    if suffix in TS_SUFFIX_REMAP:
        unresolved += [stem + ext for ext in TS_SUFFIX_REMAP[suffix]]
    elif suffix not in _KNOWN_SUFFIXES:
        unresolved += [base + ext for ext in UNRESOLVED_SUFFIXES] + indexes
    return None, [r for r in (_repo_rel(u, root) for u in unresolved) if r is not None]


def resolve_relative_import(from_file: Path, spec: str, repo_root: Path) -> Path | None:
    """The repo file a relative `spec` in `from_file` loads, or None when none is on disk."""
    return _resolve(from_file, spec, repo_root)[0]


class _ImportGraph:
    """Relative imports between repo files, keyed by repo-relative path; each file read once."""

    def __init__(self, repo_root: Path) -> None:
        self.root = os.path.normpath(str(repo_root))
        self.repo_root = Path(self.root)
        self._edges: dict[str, tuple[list[str], list[str]]] = {}

    def direct(self, rel: str) -> tuple[list[str], list[str]]:
        """(files on disk `rel` loads, repo paths it imports that nothing on disk answers)."""
        cached = self._edges.get(rel)
        if cached is not None:
            return cached
        found: list[str] = []
        missing: list[str] = []
        path = self.repo_root / rel
        if path.suffix in SOURCE_SUFFIXES:
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                text = ""
            seen: set[str] = set()
            for spec in import_specs(text):
                if "${" in spec or spec in seen:
                    continue
                seen.add(spec)
                target, unresolved = _resolve(path, spec, self.repo_root)
                target_rel = _repo_rel(str(target), self.root) if target is not None else None
                if target_rel is not None:
                    found.append(target_rel)
                else:
                    missing.extend(unresolved)
        self._edges[rel] = (found, missing)
        return found, missing

    def closure(self, entries: list[str]) -> set[str]:
        """Paths `entries` load transitively (themselves included), plus imports missing on disk."""
        visited: set[str] = set()
        missing: set[str] = set()
        stack = list(entries)
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            found, gone = self.direct(cur)
            missing.update(gone)
            stack.extend(t for t in found if t not in visited)
        return visited | missing


def build_gate_import_map(
    gate_tests: dict[str, set[str]],
    repo_root: Path,
) -> dict[str, set[str]] | None:
    """Map each repo path to the gates whose tests load it; None means fail open."""
    repo_root = repo_root.resolve()
    if not repo_root.is_dir():
        return None
    graph = _ImportGraph(repo_root)
    deps: dict[str, set[str]] = {}
    for test_path, gates in gate_tests.items():
        if not (repo_root / test_path).is_file():
            return None
        for dep in graph.closure([test_path]):
            deps.setdefault(dep, set()).update(gates)
    return deps


_GATE_DEPS_CACHE: dict[tuple[str, frozenset], dict[str, set[str]] | None] = {}


def _cached_gate_deps(gate_tests: dict[str, set[str]], repo_root: Path) -> dict[str, set[str]] | None:
    key = (
        str(repo_root.resolve()),
        frozenset((t, frozenset(g)) for t, g in gate_tests.items()),
    )
    if key not in _GATE_DEPS_CACHE:
        _GATE_DEPS_CACHE[key] = build_gate_import_map(gate_tests, repo_root)
    return _GATE_DEPS_CACHE[key]


def parse_workflow_push_paths(workflow_text: str) -> list[str]:
    """Extract `on.push.paths` patterns from `.github/workflows/pion-station.yml`."""
    patterns: list[str] = []
    in_on = False
    in_push = False
    in_paths = False
    for line in workflow_text.splitlines():
        if line == "on:":
            in_on = True
            continue
        if in_on and line and not line[0].isspace():
            break
        if not in_on:
            continue
        if line == "  push:":
            in_push = True
            in_paths = False
            continue
        if in_push and re.match(r"^  [a-zA-Z0-9_-]+:", line):
            break
        if not in_push:
            continue
        if line == "    paths:":
            in_paths = True
            continue
        if in_paths:
            if re.match(r"^    [a-zA-Z0-9_-]+:", line):
                break
            m = re.match(r'^      - ["\']?([^"\']+)["\']?\s*$', line)
            if m:
                patterns.append(m.group(1))
    return patterns


def _compile_workflow_glob(pattern: str) -> re.Pattern[str]:
    parts: list[str] = ["^"]
    i = 0
    n = len(pattern)
    while i < n:
        if pattern[i:i + 2] == "**":
            parts.append(".*")
            i += 2
        elif pattern[i] == "*":
            parts.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            parts.append("[^/]")
            i += 1
        else:
            parts.append(re.escape(pattern[i]))
            i += 1
    parts.append("$")
    return re.compile("".join(parts))


def _matches_any_push_path(path: str, compiled: list[re.Pattern[str]]) -> bool:
    return any(rx.match(path) is not None for rx in compiled)


def _may_be_in_gate_deps(p: str, gate_tests: dict[str, set[str]]) -> bool:
    """Whether `plan` could find this path in the import map (judged by its name alone)."""
    if p in gate_tests:
        return True
    if (
        p in WORKFLOW_WIDE_EXACT
        or p == "pion/station/scripts/test_ci_plan_pion_station.py"
        or _is_pion_station_doc(p)
        or p == PASSKEY_HOOK_PION
        or p.startswith("pion/base/packages/base_codec/")
        or p.startswith(IMPORT_MAP_EXEMPT_PREFIXES)
        or p.startswith(_LAZY_SKIP_PREFIXES)
        or p.endswith(".md")
    ):
        return False
    _, ext = os.path.splitext(p)
    return ext == "" or ext in _KNOWN_SUFFIXES


def import_map_matters(
    paths: list[str],
    gate_tests: dict[str, set[str]],
    *,
    pr_mode: bool = False,
    allow_unrelated: bool = False,
    push_patterns: list[str] | None = None,
) -> bool:
    """Whether any import map could change this plan; building one reads thousands of files a plan job has not fetched.

    A path in the map only adds the gates that load it, or keeps an unknown path from failing open. So every map's plan
    lies between those of no path mapped, all mapped to no gate, and all mapped to every gate: where the three agree,
    so does the real map's.
    """
    cleaned = [_normalize_path(p) for p in paths if p.strip()]
    cands = [p for p in cleaned if _may_be_in_gate_deps(p, gate_tests)]
    if not cands:
        return False
    bounds: list[dict[str, set[str]]] = [{}, {p: set() for p in cands}, {p: set(ALL_GATE_KEYS) for p in cands}]
    plans = [
        plan(
            cleaned,
            gate_tests,
            pr_mode=pr_mode,
            allow_unrelated=allow_unrelated,
            gate_deps=deps,
            push_patterns=push_patterns,
        )
        for deps in bounds
    ]
    return any(p != plans[0] for p in plans[1:])


def plan(
    paths: list[str],
    gate_tests: dict[str, set[str]],
    *,
    main: bool = False,
    force_all: bool = False,
    pr_mode: bool = False,
    allow_unrelated: bool = False,
    gate_deps: dict[str, set[str]] | None = None,
    repo_root: Path | None = None,
    push_patterns: list[str] | None = None,
) -> dict[str, bool]:
    if force_all or main:
        return _all_true()

    cleaned = [_normalize_path(p) for p in paths if p.strip()]
    if not cleaned:
        return _all_true()

    compiled_push = [_compile_workflow_glob(pat) for pat in push_patterns] if push_patterns else []
    if allow_unrelated and not compiled_push:
        # Unfiltered mode requires on.push.paths patterns to uphold fail-open safety.
        return _all_true()

    if gate_deps is None:
        if import_map_matters(
            cleaned, gate_tests, pr_mode=pr_mode, allow_unrelated=allow_unrelated, push_patterns=push_patterns
        ):
            gate_deps = _cached_gate_deps(gate_tests, repo_root or DEFAULT_REPO_ROOT)
            if gate_deps is None:
                # The import map could not be built: nothing may be skipped.
                return _all_true()
        else:
            gate_deps = {}

    out = {k: False for k in ALL_OUTPUT_KEYS}
    matched_any_known = False

    for p in cleaned:
        p_matched = False

        if p in WORKFLOW_WIDE_EXACT:
            return _all_true()

        if p == "pion/station/scripts/test_ci_plan_pion_station.py" or _is_pion_station_doc(p):
            # Planner test runs unconditionally in pion-unit; docs do not affect binaries or tests.
            matched_any_known = True
            continue

        if p == PASSKEY_HOOK_PION:
            for k in gate_tests.get(PASSKEY_HOOK_TEST) or ALL_GATE_KEYS:
                out[k] = True
            matched_any_known = True
            continue

        if p.startswith("pion/base/packages/base_codec/"):
            out["run_pion_station_unit"] = True
            out["run_pion_base_unit"] = True
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p in gate_deps and not p.startswith(IMPORT_MAP_EXEMPT_PREFIXES):
            # Loaded by these gates' tests; later rules may widen.
            for k in gate_deps[p]:
                out[k] = True
            matched_any_known = True
            p_matched = True

        if p.startswith("pion/base/"):
            out["run_pion_base_unit"] = True
            matched_any_known = True
            continue

        if p.startswith("pion/station/"):
            out["run_pion_station_unit"] = True
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("pion/station-test-harness/"):
            out["run_build_linux"] = True
            matched_any_known = True
            continue

        if p in BUILD_AND_GATES_EXACT or p.startswith(BUILD_AND_GATES_PREFIXES):
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/native/"):
            # Native parts no gate test runs: the gates take the prebuilt pion-reader alone.
            matched_any_known = True
            continue

        if p in SHARED_STATION_TEST_EXACT or p.startswith(NON_IMPORT_ASSET_PREFIXES):
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p in gate_tests:
            # Its own gates, plus any gate whose test imports it.
            for k in gate_tests[p] | gate_deps.get(p, set()):
                out[k] = True
            matched_any_known = True
            continue

        if p.startswith("pion/station-host/tests/e2e/"):
            # Shared helper under pion/station-host/tests/e2e/: enable all gates using prebuilt pion-reader.
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/"):
            # Any station test helper or unlisted station file: run every gate using
            # prebuilt pion-reader (skipping pionc unit tests and build-linux).
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if not p_matched and compiled_push and _matches_any_push_path(p, compiled_push):
            # A workflow-triggering path was not matched by any known rule: fail open.
            return _all_true()

    if not matched_any_known:
        if allow_unrelated:
            return _finalize(out)
        # Workflow triggered on a path outside our known rules: fail open.
        return _all_true()

    if pr_mode:
        # On pull_request, keep fast pion unit checks and direct gate test / harness edits;
        # defer indirect build-linux and gate-* suites to merge_group (enforced by pion-station-gate).
        direct_gates: set[str] = set()
        direct_harness = False
        for p in cleaned:
            if p in gate_tests:
                direct_gates.update(gate_tests[p])
            elif p == PASSKEY_HOOK_PION:
                direct_gates.update(gate_tests.get(PASSKEY_HOOK_TEST) or ALL_GATE_KEYS)
            elif p.startswith(("pion/station-test-harness/", "pion/station/tests/dedup/")):
                direct_harness = True
        for k in ALL_GATE_KEYS:
            if k not in direct_gates:
                out[k] = False
        if not direct_harness and not any(out[k] for k in ALL_GATE_KEYS):
            out["run_build_linux"] = False

    return _finalize(out)


def _run_age_seconds(run: dict, now_epoch: float) -> float | None:
    ts = run.get("updated_at") or run.get("created_at")
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, now_epoch - dt.timestamp())
    except ValueError:
        return None


# Keep the sparse-checkout planners self-contained. Only main uses a persistent connection.
_connection = ContextVar("pion_plan_connection", default=None)


@contextmanager
def _github_session():
    if urllib.request.getproxies().get("https"):
        yield
        return
    conn = http.client.HTTPSConnection("api.github.com")
    reset = _connection.set(conn)
    try:
        yield
    finally:
        _connection.reset(reset)
        conn.close()


def _read_json(req: urllib.request.Request, timeout: float):
    conn = _connection.get()
    if conn is None or req.type != "https" or req.host != "api.github.com":
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return json.load(response)

    headers = dict(req.header_items())
    headers.update({"User-Agent": "pion-ci-plan", "Accept-Encoding": "gzip"})
    reused = conn.sock is not None
    try:
        conn.timeout = timeout
        if reused:
            conn.sock.settimeout(timeout)
        start = time.monotonic()
        while True:
            try:
                conn.request("GET", req.selector, headers=headers)
                response = conn.getresponse()
                break
            except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError):
                # A peer can close an idle socket. Reconnect once within this GET's budget.
                if not reused:
                    raise
                conn.close()
                reused = False
                conn.timeout = timeout - (time.monotonic() - start)
                if conn.timeout <= 0:
                    raise TimeoutError("GitHub request deadline")
        with response:
            if response.status != 200:
                raise urllib.error.HTTPError(req.full_url, response.status, response.reason, response.headers, None)
            data = response.read()
            if (response.getheader("Content-Encoding") or "").strip().lower() == "gzip":
                data = gzip.decompress(data)
            return json.loads(data)
    except http.client.HTTPException as exc:
        conn.close()
        raise urllib.error.URLError(exc) from exc
    except Exception:
        conn.close()
        raise


def _http_get_json(url: str, token: str, *, timeout: float = 15.0, attempts: int = 2) -> dict:
    last_err: Exception | None = None
    for attempt in range(max(1, attempts)):
        req = urllib.request.Request(url, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        try:
            payload = _read_json(req, timeout=max(1.0, timeout))
            if not isinstance(payload, dict):
                raise ValueError("GitHub API response is not a JSON object")
            return payload
        except urllib.error.HTTPError as e:
            last_err = e
            if attempt + 1 >= attempts or e.code not in (429, 500, 502, 503, 504):
                raise
        except (TimeoutError, OSError, urllib.error.URLError) as e:
            last_err = e
            if attempt + 1 >= attempts:
                raise
        time.sleep(min(1.0, 0.4 * (attempt + 1)))
    assert last_err is not None
    raise last_err


def _default_fetch_runs(api: str, repo: str, token: str) -> list[dict]:
    url = f"{api}/repos/{repo}/actions/workflows/pion-station.yml/runs?branch=main&event=push&status=completed&per_page=10"
    payload = _http_get_json(url, token, timeout=15.0, attempts=2)
    runs = payload.get("workflow_runs")
    if not isinstance(runs, list):
        raise ValueError("workflow_runs missing from GitHub API response")
    return runs


def _default_fetch_mg_runs(api: str, repo: str, token: str, timeout: float = 15.0) -> list[dict]:
    url = f"{api}/repos/{repo}/actions/workflows/pion-station.yml/runs?event=merge_group&status=success&per_page=25"
    payload = _http_get_json(url, token, timeout=timeout, attempts=3)
    runs = payload.get("workflow_runs")
    if not isinstance(runs, list):
        raise ValueError("workflow_runs missing from GitHub API response")
    return runs


def _default_fetch_pr_runs(api: str, repo: str, token: str, timeout: float = 15.0) -> list[dict]:
    url = f"{api}/repos/{repo}/actions/workflows/pion-station.yml/runs?event=pull_request&status=success&per_page=15"
    payload = _http_get_json(url, token, timeout=timeout, attempts=2)
    runs = payload.get("workflow_runs")
    if not isinstance(runs, list):
        raise ValueError("workflow_runs missing from GitHub API response")
    return runs


def _default_fetch_run_jobs(api: str, repo: str, run_id: int, token: str, timeout: float = 15.0) -> list[dict]:
    url = f"{api}/repos/{repo}/actions/runs/{run_id}/jobs?per_page=30"
    payload = _http_get_json(url, token, timeout=timeout, attempts=2)
    jobs = payload.get("jobs")
    if not isinstance(jobs, list):
        raise ValueError("jobs missing from GitHub API response")
    return jobs


def _step_succeeded(job: dict, step_name: str) -> bool:
    steps = job.get("steps")
    if not isinstance(steps, list):
        return False
    return any(
        isinstance(s, dict)
        and s.get("name") == step_name
        and s.get("conclusion") == "success"
        for s in steps
    )


def _reuse_exact_tree_pr_runs(
    needed: dict[str, bool],
    *,
    api: str,
    repo: str,
    token: str,
    now: float,
    run_git,
    preserve_cache_warm: bool,
    fetch_pr_runs=None,
    fetch_run_jobs=None,
    monotonic_fn=None,
    log,
) -> dict[str, bool]:
    """Skip main jobs already executed and passed on an exact same-tree PR run (fail-open)."""
    if not any(needed.values()):
        return needed

    mono = monotonic_fn or time.monotonic
    deadline = mono() + PR_REUSE_BUDGET_S
    get_pr_runs = fetch_pr_runs or _default_fetch_pr_runs
    get_run_jobs = fetch_run_jobs or _default_fetch_run_jobs

    try:
        head_tree_id = run_git("rev-parse", "HEAD^{tree}").decode("utf-8", errors="replace").strip()
    except Exception as e:
        log(f"failed to resolve HEAD^{{tree}} ({type(e).__name__}: {e}); keeping main plan")
        return needed
    if not re.fullmatch(r"[0-9a-fA-F]{40}", head_tree_id):
        log(f"invalid HEAD^{{tree}} {head_tree_id!r}; keeping main plan")
        return needed
    head_tree_id = head_tree_id.lower()

    rem = deadline - mono()
    if rem <= 0:
        log("PR reuse budget exhausted before listing PR runs; keeping main plan")
        return needed

    try:
        pr_runs = get_pr_runs(api, repo, token, min(15.0, rem))
    except Exception as e:
        log(f"failed to list recent PR runs ({type(e).__name__}: {e}); keeping main plan")
        return needed

    matching_ids: list[int] = []
    for r in pr_runs:
        if not isinstance(r, dict):
            continue
        rid = r.get("id")
        if not isinstance(rid, int) or isinstance(rid, bool):
            continue
        if (
            r.get("event") != "pull_request"
            or r.get("status") != "completed"
            or r.get("conclusion") != "success"
            or r.get("run_attempt") != 1
            or str(r.get("path") or "").split("@")[0] != MAIN_WORKFLOW_PATH
            or (r.get("head_repository") or {}).get("full_name") != repo
        ):
            continue
        age = _run_age_seconds(r, now)
        if age is None or age > MAIN_INCREMENTAL_MAX_AGE_S:
            continue
        hc = r.get("head_commit")
        tree_id = hc.get("tree_id") if isinstance(hc, dict) else None
        if not isinstance(tree_id, str) or tree_id.lower() != head_tree_id:
            continue
        matching_ids.append(rid)

    if not matching_ids:
        return needed

    matching_ids.sort(reverse=True)
    preserve_keys = frozenset({"run_pion_station_unit", "run_build_linux"}) if preserve_cache_warm else frozenset()
    orig_run_build_linux = bool(needed.get("run_build_linux"))
    updated = dict(needed)
    reused_keys: list[str] = []

    def _reusable_remaining() -> bool:
        check_keys = ("run_pion_station_unit", "run_pion_base_unit") + tuple(k for k, _ in PR_REUSE_JOB_KEYS)
        return any(updated[k] and k not in preserve_keys for k in check_keys)

    for rid in matching_ids:
        if not _reusable_remaining():
            break
        rem = deadline - mono()
        if rem <= 0:
            log("PR reuse 25s budget exceeded; keeping remaining main jobs")
            break
        try:
            jobs = get_run_jobs(api, repo, rid, token, min(10.0, rem))
        except Exception as e:
            log(f"failed to fetch jobs for PR run {rid} ({type(e).__name__}: {e}); skipping run")
            continue

        jobs_by_name = {
            j["name"]: j
            for j in jobs
            if isinstance(j, dict) and isinstance(j.get("name"), str)
        }
        pion_unit = jobs_by_name.get("pion-unit")
        if (
            not isinstance(pion_unit, dict)
            or pion_unit.get("status") != "completed"
            or pion_unit.get("conclusion") != "success"
            or not _step_succeeded(pion_unit, PR_REUSE_STEP_PROOF)
        ):
            continue

        if (
            updated["run_pion_station_unit"]
            and "run_pion_station_unit" not in preserve_keys
            and _step_succeeded(pion_unit, PR_REUSE_STEP_STATION_UNIT)
        ):
            updated["run_pion_station_unit"] = False
            reused_keys.append("run_pion_station_unit")

        if (
            updated["run_pion_base_unit"]
            and "run_pion_base_unit" not in preserve_keys
            and _step_succeeded(pion_unit, PR_REUSE_STEP_BASE_UNIT)
        ):
            updated["run_pion_base_unit"] = False
            reused_keys.append("run_pion_base_unit")

        for key, job_name in PR_REUSE_JOB_KEYS:
            if not updated[key] or key in preserve_keys:
                continue
            job = jobs_by_name.get(job_name)
            if (
                isinstance(job, dict)
                and job.get("status") == "completed"
                and job.get("conclusion") == "success"
            ):
                updated[key] = False
                reused_keys.append(key)

    # Keep build-linux when any gate still needs to run and build-linux was originally required,
    # so downstream gates receive the freshly built `pion-station-linux-bins` artifact.
    if orig_run_build_linux and any(updated[k] for k in ALL_GATE_KEYS):
        updated["run_build_linux"] = True
        reused_keys = [k for k in reused_keys if k != "run_build_linux"]

    if reused_keys:
        log(f"reused exact-tree PR results for {head_tree_id[:12]}: skipped {', '.join(reused_keys)}")
    return _finalize(updated)


def _default_git(*args: str, cwd: Path | None = None) -> bytes:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd is not None else None,
        check=True,
        capture_output=True,
        timeout=30,
    ).stdout


def _mg_passed_keys(jobs: list[dict]) -> set[str]:
    """Return output keys that actually executed and succeeded in a green `merge_group` run."""
    jobs_by_name = {
        j["name"]: j
        for j in jobs
        if isinstance(j, dict) and isinstance(j.get("name"), str)
    }
    pion_unit = jobs_by_name.get("pion-unit")
    if (
        not isinstance(pion_unit, dict)
        or pion_unit.get("status") != "completed"
        or pion_unit.get("conclusion") != "success"
    ):
        return set()
    passed: set[str] = set()
    if _step_succeeded(pion_unit, PR_REUSE_STEP_STATION_UNIT):
        passed.add("run_pion_station_unit")
    if _step_succeeded(pion_unit, PR_REUSE_STEP_BASE_UNIT):
        passed.add("run_pion_base_unit")
    for key, job_name in PR_REUSE_JOB_KEYS:
        job = jobs_by_name.get(job_name)
        if (
            isinstance(job, dict)
            and job.get("status") == "completed"
            and job.get("conclusion") == "success"
        ):
            passed.add(key)
    return passed


def _first_parent_ancestors(run_git, limit: int = MG_ANCESTOR_MAX_DEPTH) -> list[tuple[str, str]]:
    """Return up to `limit` first-parent ancestors `(commit_sha, tree_sha)` behind HEAD."""
    try:
        raw = run_git("log", "--first-parent", "-n", str(limit + 1), "--format=%H %T", "HEAD").decode(
            "utf-8", errors="replace",
        )
    except Exception:
        return []
    out: list[tuple[str, str]] = []
    for line in raw.splitlines():
        parts = line.strip().split()
        if (
            len(parts) == 2
            and re.fullmatch(r"[0-9a-fA-F]{40}", parts[0])
            and re.fullmatch(r"[0-9a-fA-F]{40}", parts[1])
        ):
            out.append((parts[0].lower(), parts[1].lower()))
    return out[1:limit + 1]


def _reuse_merge_group_runs(
    needed: dict[str, bool],
    *,
    gate_tests: dict[str, set[str]],
    workflow_text: str,
    gate_deps: dict[str, set[str]] | None,
    repo_root: Path,
    api: str,
    repo: str,
    token: str,
    now: float,
    run_git,
    preserve_cache_warm: bool,
    orig_run_build_linux: bool,
    fetch_mg_runs=None,
    fetch_run_jobs=None,
    monotonic_fn=None,
    log,
) -> dict[str, bool]:
    """Skip main jobs already executed and passed on an exact or first-parent-ancestor green `merge_group` run."""
    if not any(needed.values()):
        return needed

    mono = monotonic_fn or time.monotonic
    deadline = mono() + PR_REUSE_BUDGET_S
    get_mg_runs = fetch_mg_runs or _default_fetch_mg_runs
    get_run_jobs = fetch_run_jobs or _default_fetch_run_jobs

    try:
        head_tree_id = run_git("rev-parse", "HEAD^{tree}").decode("utf-8", errors="replace").strip()
    except Exception as e:
        log(f"failed to resolve HEAD^{{tree}} ({type(e).__name__}: {e}); skipping merge_group reuse")
        return needed
    if not re.fullmatch(r"[0-9a-fA-F]{40}", head_tree_id):
        log(f"invalid HEAD^{{tree}} {head_tree_id!r}; skipping merge_group reuse")
        return needed
    head_tree_id = head_tree_id.lower()

    rem = deadline - mono()
    if rem <= 0:
        log("merge_group reuse budget exhausted before listing runs; keeping main plan")
        return needed

    try:
        mg_runs = get_mg_runs(api, repo, token, min(15.0, rem))
    except Exception as e:
        log(f"failed to list recent merge_group runs ({type(e).__name__}: {e}); skipping merge_group reuse")
        return needed

    runs_by_tree: dict[str, list[int]] = {}
    for r in mg_runs:
        if not isinstance(r, dict):
            continue
        rid = r.get("id")
        if not isinstance(rid, int) or isinstance(rid, bool):
            continue
        if (
            r.get("event") != "merge_group"
            or r.get("status") != "completed"
            or r.get("conclusion") != "success"
            or r.get("run_attempt") != 1
            or str(r.get("path") or "").split("@")[0] != MAIN_WORKFLOW_PATH
            or (r.get("head_repository") or {}).get("full_name") != repo
        ):
            continue
        age = _run_age_seconds(r, now)
        if age is None or age > MAIN_INCREMENTAL_MAX_AGE_S:
            continue
        hc = r.get("head_commit")
        tree_id = hc.get("tree_id") if isinstance(hc, dict) else None
        if not isinstance(tree_id, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", tree_id):
            continue
        runs_by_tree.setdefault(tree_id.lower(), []).append(rid)

    if not runs_by_tree:
        return needed
    for ids in runs_by_tree.values():
        ids.sort(reverse=True)

    preserve_keys = frozenset({"run_pion_station_unit", "run_build_linux"}) if preserve_cache_warm else frozenset()
    reusable_keys = ("run_pion_station_unit", "run_pion_base_unit") + tuple(k for k, _ in PR_REUSE_JOB_KEYS)
    updated = dict(needed)
    jobs_cache: dict[int, set[str] | None] = {}
    reused_exact: list[str] = []
    reused_anc: list[str] = []

    def _reusable_remaining() -> bool:
        return any(updated[k] and k not in preserve_keys for k in reusable_keys)

    def _passed_for_run(rid: int) -> set[str]:
        if rid in jobs_cache:
            return jobs_cache[rid] or set()
        rem_inner = deadline - mono()
        if rem_inner <= 0:
            return set()
        try:
            jobs = get_run_jobs(api, repo, rid, token, min(10.0, rem_inner))
            passed = _mg_passed_keys(jobs)
            jobs_cache[rid] = passed
            return passed
        except Exception as e:
            log(f"failed to fetch jobs for merge_group run {rid} ({type(e).__name__}: {e}); skipping run")
            jobs_cache[rid] = None
            return set()

    # 1. Exact HEAD^{tree} match.
    for rid in runs_by_tree.get(head_tree_id, ()):
        if not _reusable_remaining():
            break
        if deadline - mono() <= 0:
            log("merge_group reuse 25s budget exceeded; keeping remaining main jobs")
            break
        passed = _passed_for_run(rid)
        for k in reusable_keys:
            if updated[k] and k not in preserve_keys and k in passed:
                updated[k] = False
                reused_exact.append(k)

    # 2. First-parent ancestors (up to 12 commits back).
    if _reusable_remaining() and deadline - mono() > 0:
        push_patterns = parse_workflow_push_paths(workflow_text) if workflow_text else None
        for anc_sha, anc_tree in _first_parent_ancestors(run_git, MG_ANCESTOR_MAX_DEPTH):
            if not _reusable_remaining():
                break
            if anc_tree not in runs_by_tree:
                continue
            if deadline - mono() <= 0:
                log("merge_group ancestor reuse 25s budget exceeded; keeping remaining main jobs")
                break
            try:
                raw_diff = run_git("diff", "--no-renames", "--name-only", "-z", anc_sha, "HEAD")
                anc_diff = [part.decode("utf-8", errors="surrogateescape") for part in raw_diff.split(b"\0") if part]
            except Exception as e:
                log(f"git diff {anc_sha[:12]}..HEAD failed ({type(e).__name__}: {e}); skipping ancestor")
                continue
            if not anc_diff:
                continue
            anc_cache_warm = any(p in CACHE_WARM_PATHS for p in anc_diff)
            anc_plan = plan(
                anc_diff,
                gate_tests,
                allow_unrelated=True,
                gate_deps=gate_deps,
                repo_root=repo_root,
                push_patterns=push_patterns,
            )
            if all(anc_plan.values()):
                continue
            anc_preserve = preserve_keys | (
                frozenset({"run_pion_station_unit", "run_build_linux"}) if anc_cache_warm else frozenset()
            )
            for rid in runs_by_tree[anc_tree]:
                # Only request jobs if this ancestor can still satisfy a pending key.
                eligible = [k for k in reusable_keys if updated[k] and k not in anc_preserve and not anc_plan[k]]
                if not eligible or deadline - mono() <= 0:
                    break
                passed = _passed_for_run(rid)
                for k in eligible:
                    if k in passed:
                        updated[k] = False
                        reused_anc.append(f"{k}@{anc_sha[:8]}")

    if orig_run_build_linux and any(updated[k] for k in ALL_GATE_KEYS):
        updated["run_build_linux"] = True
        reused_exact = [k for k in reused_exact if k != "run_build_linux"]
        reused_anc = [k for k in reused_anc if not k.startswith("run_build_linux@")]

    if reused_exact:
        log(f"reused exact-tree merge_group results for {head_tree_id[:12]}: skipped {', '.join(reused_exact)}")
    if reused_anc:
        log(f"reused ancestor merge_group results: skipped {', '.join(reused_anc)}")
    return _finalize(updated)


@_github_session()
def plan_main_incremental(
    gate_tests: dict[str, set[str]],
    *,
    workflow_text: str = "",
    gate_deps: dict[str, set[str]] | None = None,
    repo_root: Path | None = None,
    env: dict[str, str] | None = None,
    now_epoch: float | None = None,
    fetch_runs=None,
    fetch_mg_runs=None,
    fetch_pr_runs=None,
    fetch_run_jobs=None,
    monotonic_fn=None,
    git_fn=None,
    log=None,
) -> dict[str, bool]:
    """Incremental planner for `push: main` against the latest green completed `main` run (fail-open)."""
    _log = log or (lambda msg: print(f"pion-station main plan: {msg}", file=sys.stderr, flush=True))
    environ = os.environ if env is None else env
    now = time.time() if now_epoch is None else now_epoch
    root = repo_root or DEFAULT_REPO_ROOT
    run_git = git_fn or (lambda *args: _default_git(*args, cwd=root))
    get_runs = fetch_runs or _default_fetch_runs

    token = (environ.get("GH_TOKEN") or environ.get("GITHUB_TOKEN") or "").strip()
    repo = (environ.get("GITHUB_REPOSITORY") or "").strip()
    run_id_raw = (environ.get("GITHUB_RUN_ID") or "").strip()
    run_number_raw = (environ.get("GITHUB_RUN_NUMBER") or "").strip()
    head_sha = (environ.get("GITHUB_SHA") or "").strip()
    api = (environ.get("GITHUB_API_URL") or "https://api.github.com").strip().rstrip("/")
    if not (token and repo and run_id_raw and run_number_raw and head_sha):
        _log("missing GitHub Actions env vars; failing open to all jobs")
        return _all_true()

    try:
        current_run_id = int(run_id_raw)
        current_run_number = int(run_number_raw)
    except ValueError:
        _log("non-integer GITHUB_RUN_ID/GITHUB_RUN_NUMBER; failing open to all jobs")
        return _all_true()

    needed = _all_true()
    diff_paths: list[str] | None = None

    try:
        runs = get_runs(api, repo, token)
    except Exception as e:
        _log(f"failed to list recent main runs ({type(e).__name__}: {e}); failing open to all jobs")
        runs = None

    if runs is not None:
        cands: list[dict] = []
        for r in runs:
            if not isinstance(r, dict):
                continue
            rid = r.get("id")
            rnum = r.get("run_number")
            if not isinstance(rid, int) or not isinstance(rnum, int):
                continue
            if rid == current_run_id or rnum >= current_run_number:
                continue
            if (
                r.get("event") != "push"
                or r.get("head_branch") != "main"
                or r.get("status") != "completed"
                or str(r.get("path") or "").split("@")[0] != MAIN_WORKFLOW_PATH
                or (r.get("head_repository") or {}).get("full_name") != repo
            ):
                continue
            if r.get("conclusion") == "cancelled":
                continue
            cands.append(r)

        cands.sort(key=lambda r: r["run_number"], reverse=True)
        if not cands:
            _log("no earlier non-cancelled completed main run found; failing open to all jobs")
        else:
            baseline = cands[0]
            base_sha = str(baseline.get("head_sha") or "")
            age = _run_age_seconds(baseline, now)
            if baseline.get("conclusion") != "success":
                _log(f"latest baseline run {baseline['id']} (#{baseline['run_number']}) conclusion={baseline.get('conclusion')!r}; failing open to all jobs")
            elif baseline.get("run_attempt") != 1:
                _log(f"latest baseline run {baseline['id']} run_attempt={baseline.get('run_attempt')!r}; failing open to all jobs")
            elif age is None or age > MAIN_INCREMENTAL_MAX_AGE_S:
                _log(f"latest baseline run {baseline['id']} age={age}s exceeds 24h; failing open to all jobs")
            elif not re.fullmatch(r"[0-9a-f]{40}", base_sha) or base_sha == head_sha:
                _log(f"invalid or identical baseline sha {base_sha!r}; failing open to all jobs")
            else:
                try:
                    actual_head = run_git("rev-parse", "HEAD").decode("utf-8", errors="replace").strip()
                    if actual_head != head_sha:
                        _log(f"HEAD {actual_head} != GITHUB_SHA {head_sha}; failing open to all jobs")
                    else:
                        run_git("merge-base", "--is-ancestor", base_sha, "HEAD")
                        raw_diff = run_git("diff", "--no-renames", "--name-only", "-z", base_sha, "HEAD")
                        parsed_paths = [part.decode("utf-8", errors="surrogateescape") for part in raw_diff.split(b"\0") if part]
                        if not parsed_paths:
                            _log(f"empty diff {base_sha[:12]}..HEAD; failing open to all jobs")
                        else:
                            diff_paths = parsed_paths
                            push_patterns = parse_workflow_push_paths(workflow_text) if workflow_text else None
                            _log(f"incremental plan from green run {baseline['id']} (#{baseline['run_number']}, {base_sha[:12]}..HEAD, {len(diff_paths)} files)")
                            needed = plan(
                                diff_paths,
                                gate_tests,
                                gate_deps=gate_deps,
                                repo_root=root,
                                push_patterns=push_patterns,
                            )
                except Exception as e:
                    _log(f"git ancestor/diff against {base_sha[:12]} failed ({type(e).__name__}: {e}); failing open to all jobs")

    orig_run_build_linux = bool(needed.get("run_build_linux"))
    if diff_paths is not None:
        mg_preserve_cache_warm = any(p in CACHE_WARM_PATHS for p in diff_paths)
    else:
        mg_preserve_cache_warm = True
        try:
            recent_ancs = _first_parent_ancestors(run_git, MG_ANCESTOR_MAX_DEPTH)
            scan_base = recent_ancs[-1][0] if recent_ancs else "HEAD~1"
            raw_recent_diff = run_git("diff", "--no-renames", "--name-only", "-z", scan_base, "HEAD")
            recent_diff = [part.decode("utf-8", errors="surrogateescape") for part in raw_recent_diff.split(b"\0") if part]
            mg_preserve_cache_warm = any(p in CACHE_WARM_PATHS for p in recent_diff)
        except Exception:
            mg_preserve_cache_warm = True

    needed = _reuse_merge_group_runs(
        needed,
        gate_tests=gate_tests,
        workflow_text=workflow_text,
        gate_deps=gate_deps,
        repo_root=root,
        api=api,
        repo=repo,
        token=token,
        now=now,
        run_git=run_git,
        preserve_cache_warm=mg_preserve_cache_warm,
        orig_run_build_linux=orig_run_build_linux,
        fetch_mg_runs=fetch_mg_runs,
        fetch_run_jobs=fetch_run_jobs,
        monotonic_fn=monotonic_fn,
        log=_log,
    )

    preserve_cache_warm = (diff_paths is None) or any(p in CACHE_WARM_PATHS for p in diff_paths)
    res = _reuse_exact_tree_pr_runs(
        needed,
        api=api,
        repo=repo,
        token=token,
        now=now,
        run_git=run_git,
        preserve_cache_warm=preserve_cache_warm,
        fetch_pr_runs=fetch_pr_runs,
        fetch_run_jobs=fetch_run_jobs,
        monotonic_fn=monotonic_fn,
        log=_log,
    )
    if orig_run_build_linux and any(res[k] for k in ALL_GATE_KEYS):
        res["run_build_linux"] = True
    return _finalize(res)


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Plan pion-station.yml jobs from changed paths")
    ap.add_argument("--all", action="store_true", dest="force_all", help="Enable all jobs")
    ap.add_argument("--main", action="store_true", help="Main branch mode (incremental + merge_group/PR tree reuse)")
    ap.add_argument("--pr", action="store_true", dest="pr_mode", help="Pull request fast-tiering mode")
    ap.add_argument(
        "--unfiltered",
        action="store_true",
        dest="allow_unrelated",
        help="Allow non-empty diffs with no matching workflow rules or push paths to return all-false",
    )
    ap.add_argument(
        "--needs-import-map",
        action="store_true",
        help="Print whether planning these paths reads the import map (true) or the path rules decide alone (false)",
    )
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    ap.add_argument(
        "--workflow",
        default=".github/workflows/pion-station.yml",
        help="Path to pion-station.yml for extracting gate-* test mappings",
    )
    ap.add_argument(
        "--repo-root",
        default=None,
        help="Repository root for the import closure (default: from --workflow, else this script's repo)",
    )
    args = ap.parse_args(argv)

    gate_tests: dict[str, set[str]] = {}
    workflow_text = ""
    wf_path = Path(args.workflow)
    if wf_path.is_file():
        workflow_text = wf_path.read_text(encoding="utf-8")
        gate_tests = parse_workflow_gate_tests(workflow_text)
    elif not args.force_all:
        res = _all_true()
        for k in ALL_OUTPUT_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    if args.repo_root is not None:
        repo_root = Path(args.repo_root)
    elif wf_path.is_file() and wf_path.resolve().parent.parent.name == ".github":
        repo_root = wf_path.resolve().parents[2]
    else:
        repo_root = DEFAULT_REPO_ROOT

    if args.force_all:
        res = _all_true()
    elif args.main:
        has_main_env = bool(
            (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"))
            and os.environ.get("GITHUB_REPOSITORY")
            and os.environ.get("GITHUB_RUN_ID")
            and os.environ.get("GITHUB_RUN_NUMBER")
            and os.environ.get("GITHUB_SHA")
        )
        if has_main_env and workflow_text:
            try:
                gate_deps = build_gate_import_map(gate_tests, repo_root)
                if gate_deps is None:
                    res = _all_true()
                else:
                    res = plan_main_incremental(
                        gate_tests,
                        workflow_text=workflow_text,
                        gate_deps=gate_deps,
                        repo_root=repo_root,
                    )
            except Exception as e:
                print(f"pion-station main plan: unexpected error ({type(e).__name__}: {e}); failing open", file=sys.stderr, flush=True)
                res = _all_true()
        else:
            res = _all_true()
    else:
        paths = read_paths_from_stream(args.nul)
        push_patterns = parse_workflow_push_paths(workflow_text) if (args.allow_unrelated and workflow_text) else None
        if args.needs_import_map:
            needed = import_map_matters(
                paths,
                gate_tests,
                pr_mode=args.pr_mode,
                allow_unrelated=args.allow_unrelated,
                push_patterns=push_patterns,
            )
            print("true" if needed else "false")
            return 0
        res = plan(
            paths,
            gate_tests,
            pr_mode=args.pr_mode,
            allow_unrelated=args.allow_unrelated,
            repo_root=repo_root,
            push_patterns=push_patterns,
        )
    for k in ALL_OUTPUT_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
