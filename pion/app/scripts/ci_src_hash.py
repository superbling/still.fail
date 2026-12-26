#!/usr/bin/env python3
"""Compute a deterministic 16-hex CAS `src_hash` for a `pion-ui.yml` job.

Hashes `git ls-tree -r -z` entries for the requested `HEAD:<root>` trees after
excluding files that do not enter `pionc` compilation (Markdown docs, external
test suites/scripts, platform dirs not built by the job, Lean/Tamarin/JS rules
artifacts, and `*_test.pion` files outside the job's compiled test targets).
"""

from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
from pathlib import Path
from typing import Iterable, Sequence

# Directories inside the hashed workspace roots that never enter `pionc` compilation
# for any `pion-ui.yml` job (`pion/app/web/` and `pion/app/windows/` are controlled
# per job via `--exclude-dir`).
ALWAYS_EXCLUDED_DIRS: tuple[str, ...] = (
    "pion/app/android/",
    "pion/app/e2e/",
    "pion/app/ios/",
    "pion/app/linux/",
    "pion/app/macos/",
    "pion/app/screens/",
    "pion/app/scripts/",
    "pion/client-core/scripts/",
    "pion/client-core/test/",
    "pion/rules/js/",
    "pion/rules/proofs/",
    "pion/rules/protocol/",
    "pion/rules/scripts/",
    "pion/rules/test/",
)

ALWAYS_EXCLUDED_FILES: frozenset[str] = frozenset({
    "pion/rules/build.sh",
})

# `*_test.pion` files explicitly listed in `pion/app/packages/*/pion.toml` [targets].
# Verified against `pion.toml` and every job's `sparse-checkout` by `test_ci_plan_pion_ui.py`.
APP_TARGET_TESTS: frozenset[str] = frozenset({
    "pion/app/packages/core/src/no_engine_native_test.pion",
    "pion/app/packages/core/src/pion_client_core_e2e_test.pion",
    "pion/app/packages/sf_smoke/src/core_bridge_test.pion",
    "pion/app/packages/sfreplay/src/platform_native_test.pion",
    "pion/app/packages/sfscreens/src/platform_native_test.pion",
    "pion/app/packages/stillfail/src/crash_pending_test.pion",
    "pion/app/packages/sflink_native/src/station_ask_test.pion",
})


def _norm_prefix(prefix: str) -> str:
    norm = prefix.replace("\\", "/").lstrip("./")
    if not norm:
        raise ValueError("empty directory prefix")
    return norm if norm.endswith("/") else norm + "/"


def _norm_path(path: str) -> str:
    norm = path.replace("\\", "/").lstrip("./")
    if not norm:
        raise ValueError("empty file path")
    return norm


def _parse_specs(specs: Sequence[str]) -> tuple[str, list[str]]:
    if not specs:
        raise ValueError("at least one <rev>:<path> tree spec is required")
    rev: str | None = None
    roots: list[str] = []
    seen: set[str] = set()
    for spec in specs:
        if ":" not in spec:
            raise ValueError(f"expected <rev>:<path> tree spec, got {spec!r}")
        spec_rev, raw_path = spec.split(":", 1)
        if not spec_rev or not raw_path:
            raise ValueError(f"invalid tree spec {spec!r}")
        if rev is None:
            rev = spec_rev
        elif spec_rev != rev:
            raise ValueError(f"all tree specs must share revision {rev!r}, got {spec!r}")
        root = raw_path.replace("\\", "/").rstrip("/")
        if not root or root.startswith("/"):
            raise ValueError(f"invalid tree root {raw_path!r} in {spec!r}")
        if root not in seen:
            seen.add(root)
            roots.append(root)
    assert rev is not None
    return rev, roots


def should_include_path(
    path: str,
    *,
    keep_tests: Sequence[str] = (),
    keep_files: frozenset[str] = frozenset(),
    exclude_dirs: Sequence[str] = (),
    exclude_wbtests: bool = False,
) -> bool:
    """Return True when `path` can affect compiled Pion CAS output for a job."""
    if path.endswith(".md") or path in ALWAYS_EXCLUDED_FILES:
        return False
    for prefix in ALWAYS_EXCLUDED_DIRS:
        if path.startswith(prefix):
            return False
    for prefix in exclude_dirs:
        if path.startswith(prefix):
            return False
    if exclude_wbtests and path.endswith(".pion") and "_wbtest" in path.rsplit("/", 1)[-1]:
        return False
    if path.endswith("_test.pion"):
        if path in keep_files:
            return True
        return any(path.startswith(prefix) for prefix in keep_tests)
    return True


def hash_ls_tree_entries(
    raw_ls_tree_z: bytes,
    *,
    roots: Sequence[str],
    keep_tests: Iterable[str] = (),
    keep_files: Iterable[str] = (),
    keep_app_target_tests: bool = False,
    exclude_dirs: Iterable[str] = (),
    exclude_wbtests: bool = False,
) -> str:
    """Filter `git ls-tree -r -z` output and return the 16-hex SHA-256 digest."""
    norm_keep_tests = tuple(_norm_prefix(p) for p in keep_tests)
    norm_exclude_dirs = tuple(_norm_prefix(p) for p in exclude_dirs)
    norm_keep_files = frozenset(_norm_path(p) for p in keep_files)
    if keep_app_target_tests:
        norm_keep_files |= APP_TARGET_TESTS

    root_prefixes = tuple(r.rstrip("/") + "/" for r in roots)
    root_seen = {r: False for r in root_prefixes}
    kept: list[tuple[bytes, bytes]] = []

    for rec in raw_ls_tree_z.split(b"\0"):
        if not rec:
            continue
        meta, sep, path_b = rec.partition(b"\t")
        if not sep or not path_b:
            raise ValueError(f"malformed git ls-tree record: {rec!r}")
        path_s = path_b.decode("utf-8", "surrogateescape")
        for prefix in root_prefixes:
            if path_s.startswith(prefix):
                root_seen[prefix] = True
                break
        if should_include_path(
            path_s,
            keep_tests=norm_keep_tests,
            keep_files=norm_keep_files,
            exclude_dirs=norm_exclude_dirs,
            exclude_wbtests=exclude_wbtests,
        ):
            kept.append((path_b, meta))

    missing = [p.rstrip("/") for p, ok in root_seen.items() if not ok]
    if missing:
        raise ValueError(f"tree root(s) produced no entries: {', '.join(missing)}")
    if not kept:
        raise ValueError("no entries remained after filtering")

    kept.sort(key=lambda item: item[0])
    h = hashlib.sha256()
    for path_b, meta in kept:
        h.update(meta)
        h.update(b"\t")
        h.update(path_b)
        h.update(b"\0")
    return h.hexdigest()[:16]


def compute_src_hash(
    specs: Sequence[str],
    *,
    keep_tests: Iterable[str] = (),
    keep_files: Iterable[str] = (),
    keep_app_target_tests: bool = False,
    exclude_dirs: Iterable[str] = (),
    exclude_wbtests: bool = False,
    cwd: Path | str | None = None,
) -> str:
    rev, roots = _parse_specs(specs)
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "-z", rev, "--", *roots],
        cwd=cwd,
        check=True,
        stdout=subprocess.PIPE,
    )
    return hash_ls_tree_entries(
        proc.stdout,
        roots=roots,
        keep_tests=keep_tests,
        keep_files=keep_files,
        keep_app_target_tests=keep_app_target_tests,
        exclude_dirs=exclude_dirs,
        exclude_wbtests=exclude_wbtests,
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compute filtered CAS src_hash from git ls-tree.")
    parser.add_argument("--keep-tests", action="append", default=[], help="Keep *_test.pion under prefix.")
    parser.add_argument("--keep-file", action="append", default=[], help="Keep a specific *_test.pion file.")
    parser.add_argument(
        "--keep-app-target-tests",
        action="store_true",
        help="Keep the *_test.pion files declared in pion/app/packages/*/pion.toml [targets].",
    )
    parser.add_argument("--exclude-dir", action="append", default=[], help="Exclude directory prefix.")
    parser.add_argument(
        "--exclude-wbtests",
        action="store_true",
        help="Exclude *_wbtest*.pion files matching basename glob.",
    )
    parser.add_argument("specs", nargs="+", help="Git tree specs (<rev>:<path>).")
    args = parser.parse_args(argv)
    digest = compute_src_hash(
        args.specs,
        keep_tests=args.keep_tests,
        keep_files=args.keep_file,
        keep_app_target_tests=args.keep_app_target_tests,
        exclude_dirs=args.exclude_dir,
        exclude_wbtests=args.exclude_wbtests,
    )
    sys.stdout.write(digest + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
