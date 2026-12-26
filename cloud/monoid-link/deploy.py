#!/usr/bin/env python3
"""Guarded deployment script for the standalone monoid.link Cloudflare Worker (`monoid-link-server`).

Security layers (all fail-closed, stdlib only):
  1. Bundle allowlist + symlink/traversal rejection + SHA-256 & byte-length verification against
     `manifest.json`, copied into a fresh temporary staging directory before invoking Wrangler.
  2. Strict exact allowlist assertion on both the template and final rendered Wrangler config
     (exact top-level keys, values, and JSON types; no `build`, no extra bindings/routes/vars,
     no non-SQLite migrations).
  3. Dynamic collision scan against `cloud/wrangler*.jsonc` and `cloud/deploy.py` (plus a static
     floor) asserting zero Worker name or route/hostname overlap with existing Monoid Cloud Workers.
  4. Never executes any script from the `monoid-link` bundle; invokes only the pinned Wrangler binary
     at `cloud/node_modules/.bin/wrangler`.
  5. Pre- and post-deploy checks against `app.monoid.build` (including exact JWKS SHA-256 invariance)
     and `link.monoid.build`.
"""
from __future__ import annotations

import argparse
import ast
import base64
import hashlib
import http.client
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
CLOUD_DIR = HERE.parent
DEFAULT_TEMPLATE = HERE / "wrangler.jsonc"
WRANGLER_BIN = CLOUD_DIR / "node_modules" / ".bin" / "wrangler"

WORKER_NAME = "monoid-link-server"
CUSTOM_DOMAIN = "link.monoid.build"
COMPATIBILITY_DATE = "2026-09-08"
# `global_fetch_strictly_public`: the Worker reads the sign-in keys of `app.monoid.build`, a host of its own zone. Without
# the flag Cloudflare sends such a fetch past the Worker that serves them, and nobody can sign in.
COMPATIBILITY_FLAGS = ["nodejs_compat", "global_fetch_strictly_public"]

EXPECTED_DO_BINDINGS = [
    {"name": "USERS", "class_name": "UserDO"},
    {"name": "CHANNELS", "class_name": "ChannelDO"},
    {"name": "DIRECTORY", "class_name": "DirectoryDO"},
    {"name": "WS_CONNS", "class_name": "WsConnDO"},
    {"name": "RELAY_ROOMS", "class_name": "RelayRoomDO"},
]

EXPECTED_MIGRATIONS = [
    {
        "tag": "monoid-link-v1",
        "new_sqlite_classes": ["UserDO", "ChannelDO", "DirectoryDO", "WsConnDO", "RelayRoomDO"],
    },
]

EXPECTED_RATELIMITS = [
    {
        "name": "CONNECT_RATE_LIMITER",
        "namespace_id": "1001",
        "simple": {"limit": 120, "period": 60},
    },
    {
        "name": "PAIR_RATE_LIMITER",
        "namespace_id": "1002",
        "simple": {"limit": 20, "period": 60},
    },
    {
        "name": "GUEST_SIGNUP_LIMITER",
        "namespace_id": "1003",
        "simple": {"limit": 120, "period": 60},
    },
]

EXPECTED_VARS = {
    "MONOID_CLOUD_ORIGIN": "https://app.monoid.build",
    "MONOID_JWKS_URL": "https://app.monoid.build/.well-known/stillfail-grant-keys",
    "MONOID_IDENTITY_ISSUER": "stillfail-cloud",
    "MONOID_IDENTITY_AUDIENCE": "monoid.link",
    "MONOID_LINK_ENV": "production",
    "MONOID_LINK_ALLOW_PASSWORD_AUTH": "false",
    "POP_SKEW_MS": "300000",
    "ALLOW_TEST_HOOKS": "false",
}

EXPECTED_ROUTES = [
    {"pattern": CUSTOM_DOMAIN, "custom_domain": True},
]

TEMPLATE_BASE_CONFIG: dict[str, Any] = {
    "name": WORKER_NAME,
    "main": "dist/index.js",
    "compatibility_date": COMPATIBILITY_DATE,
    "compatibility_flags": COMPATIBILITY_FLAGS,
    "workers_dev": False,
    "preview_urls": False,
    "no_bundle": True,
    "routes": EXPECTED_ROUTES,
    "durable_objects": {"bindings": EXPECTED_DO_BINDINGS},
    "migrations": EXPECTED_MIGRATIONS,
    "assets": {
        "directory": "./empty-assets",
        "binding": "CLI_ASSETS",
        "run_worker_first": True,
    },
    "ratelimits": EXPECTED_RATELIMITS,
    "version_metadata": {"binding": "CF_VERSION_METADATA"},
    "vars": EXPECTED_VARS,
}

# Static safety floor in case a sibling config file is moved or renamed unexpectedly.
PROTECTED_WORKER_NAMES_FLOOR = frozenset({
    "stillfail-cloud",
    "stillfail-relay",
    "stillfail-web",
    "stillfail-web-beta",
    "stillfail-admin",
    "stillfail-preview",
    "still-fail-status",
    "still-fail-site",
    "youdid-wtf-site",
})
PROTECTED_WORKER_PREFIXES = ("stillfail-", "still-fail-")
PROTECTED_HOSTS_FLOOR = frozenset({
    "app.monoid.build",
    "org.monoid.build",
    "admin.monoid.build",
    "preview.monoid.build",
    "pool.monoid.build",
    "monoid.build",
    "monoid.zone",
    "app.monoid.zone",
    "still.fail",
    "app.still.fail",
    "admin.still.fail",
    "preview.still.fail",
    "youdid.wtf",
    "app.youdid.wtf",
    "3720.org",
    "ember.3720.org",
    "admin.ember.3720.org",
    "preview.ember.3720.org",
})

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
ACCOUNT_ID_RE = re.compile(r"^[0-9a-f]{32}$")
CLI_ASSET_RE = re.compile(r"^cli-assets/cli/([0-9a-f]{64})/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$")
FORBIDDEN_NAME_RE = re.compile(r"^(?:wrangler(?:\.[^/]*)?|package\.json|package-lock\.json|pnpm-lock\.yaml)$", re.I)
CLOUDFLARE_FAILED_RE = re.compile(
    r"\[code: (?:5\d\d|10013|10500)\]|(?:internal|authorization) server error|API returned a 5\d\d",
    re.I,
)
USER_AGENT = "monoid-link-deploy"
APP_HEALTHZ_URL = "https://app.monoid.build/healthz"
APP_JWKS_URL = "https://app.monoid.build/.well-known/stillfail-grant-keys"
LINK_BASE_URL = f"https://{CUSTOM_DOMAIN}"


def fail(message: str) -> None:
    print(f"ERROR: {message}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def _no_duplicate_keys_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"duplicate JSON key: {key!r}")
        obj[key] = value
    return obj


def parse_json_strict(raw: str, label: str) -> Any:
    try:
        return json.loads(raw, object_pairs_hook=_no_duplicate_keys_hook)
    except ValueError as err:
        fail(f"invalid JSON in {label}: {err}")


def parse_jsonc_strict(path: Path) -> dict[str, Any]:
    if not path.is_file() or path.is_symlink():
        fail(f"config template missing or symlink: {path}")
    text = path.read_text(encoding="utf-8")
    # Match cloud/deploy.py convention: strip full-line `//` comments and trailing commas.
    text = re.sub(r"^\s*//.*$", "", text, flags=re.M)
    text = re.sub(r",(\s*[}\]])", r"\1", text)
    parsed = parse_json_strict(text, str(path))
    if not isinstance(parsed, dict):
        fail(f"config template must be a JSON object: {path}")
    return parsed


def strict_equal(actual: Any, expected: Any) -> bool:
    """Recursive JSON equality that distinguishes bool from int and requires exact dict key sets."""
    if type(actual) is not type(expected):
        return False
    if isinstance(expected, dict):
        if set(actual.keys()) != set(expected.keys()):
            return False
        return all(strict_equal(actual[k], expected[k]) for k in expected)
    if isinstance(expected, list):
        if len(actual) != len(expected):
            return False
        return all(strict_equal(a, e) for a, e in zip(actual, expected))
    return actual == expected


def _diff_summary(actual: Any, expected: Any, path: str = "$") -> str:
    if type(actual) is not type(expected):
        return f"{path}: type {type(actual).__name__} != expected {type(expected).__name__}"
    if isinstance(expected, dict):
        extra = sorted(set(actual.keys()) - set(expected.keys()))
        missing = sorted(set(expected.keys()) - set(actual.keys()))
        if extra or missing:
            parts = []
            if extra:
                parts.append(f"unexpected keys {extra}")
            if missing:
                parts.append(f"missing keys {missing}")
            return f"{path}: {', '.join(parts)}"
        for key in sorted(expected.keys()):
            if not strict_equal(actual[key], expected[key]):
                return _diff_summary(actual[key], expected[key], f"{path}.{key}")
    if isinstance(expected, list):
        if len(actual) != len(expected):
            return f"{path}: length {len(actual)} != expected {len(expected)}"
        for idx, (a, e) in enumerate(zip(actual, expected)):
            if not strict_equal(a, e):
                return _diff_summary(a, e, f"{path}[{idx}]")
    return f"{path}: value {actual!r} != expected {expected!r}"


def _is_safe_rel_path(rel: str) -> bool:
    if not rel or rel.startswith("/") or rel.endswith("/") or "\\" in rel or "\x00" in rel:
        return False
    parts = rel.split("/")
    for part in parts:
        if not part or part in (".", "..") or part.startswith(".") or part.endswith(".") or part.endswith(" "):
            return False
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in part):
            return False
    return True


def _is_allowed_bundle_file(rel: str) -> bool:
    if not _is_safe_rel_path(rel):
        return False
    name = rel.rsplit("/", 1)[-1]
    if FORBIDDEN_NAME_RE.match(name):
        return False
    if rel in ("manifest.json", "dist/index.js"):
        return True
    m = CLI_ASSET_RE.match(rel)
    if not m:
        return False
    filename = m.group(2)
    if filename.endswith(".") or FORBIDDEN_NAME_RE.match(filename):
        return False
    return True


def _is_allowed_bundle_dir(rel: str) -> bool:
    if not _is_safe_rel_path(rel):
        return False
    if rel in ("dist", "cli-assets", "cli-assets/cli"):
        return True
    return bool(re.fullmatch(r"cli-assets/cli/[0-9a-f]{64}", rel))


def _parse_manifest_files(manifest: Any) -> dict[str, tuple[str, int]]:
    if not isinstance(manifest, dict):
        fail("manifest.json must be a JSON object")
    raw_files = manifest.get("files")
    if raw_files is None:
        fail("manifest.json missing required 'files' field")
    entries: dict[str, tuple[str, int]] = {}

    def record(path: Any, meta: Any) -> None:
        if not isinstance(path, str) or not _is_safe_rel_path(path):
            fail(f"manifest.json contains invalid path: {path!r}")
        if path == "manifest.json":
            fail("manifest.json must not list itself in 'files'")
        if not _is_allowed_bundle_file(path):
            fail(f"manifest.json lists disallowed file path: {path}")
        if path in entries:
            fail(f"manifest.json contains duplicate file entry: {path}")
        if not isinstance(meta, dict):
            fail(f"manifest.json entry for {path} must be an object")
        sha256 = meta.get("sha256")
        if not isinstance(sha256, str) or not SHA256_RE.fullmatch(sha256):
            fail(f"manifest.json entry for {path} has invalid sha256: {sha256!r}")
        has_bytes = "bytes" in meta
        has_size = "size" in meta
        if not has_bytes and not has_size:
            fail(f"manifest.json entry for {path} missing byte count ('bytes' or 'size')")
        if has_bytes and has_size:
            if type(meta["bytes"]) is not int or type(meta["size"]) is not int or meta["bytes"] != meta["size"]:
                fail(f"manifest.json entry for {path} has conflicting 'bytes' and 'size'")
        byte_count = meta["bytes"] if has_bytes else meta["size"]
        if type(byte_count) is not int or byte_count < 0:
            fail(f"manifest.json entry for {path} has invalid byte count: {byte_count!r}")
        entries[path] = (sha256, byte_count)

    if isinstance(raw_files, dict):
        for path, meta in raw_files.items():
            record(path, meta)
    elif isinstance(raw_files, list):
        for item in raw_files:
            if not isinstance(item, dict):
                fail("manifest.json 'files' array items must be objects")
            record(item.get("path"), item)
    else:
        fail("manifest.json 'files' must be an object or array")

    if "dist/index.js" not in entries:
        fail("manifest.json must include 'dist/index.js'")
    return entries


def validate_and_stage_bundle(bundle_dir: Path, staging_dir: Path | None = None) -> tuple[list[str], Path | None, Path | None]:
    """Validate bundle structure, allowlist, symlinks, and manifest SHA-256/byte counts.

    When `staging_dir` is provided, writes the verified file bytes into fresh `dist/` and `assets/`
    subdirectories inside `staging_dir` so Wrangler never reads directly from the untrusted directory.
    """
    try:
        root_stat = os.lstat(bundle_dir)
    except OSError as err:
        fail(f"bundle directory unavailable: {bundle_dir} ({err})")
    if stat.S_ISLNK(root_stat.st_mode):
        fail(f"bundle directory must not be a symlink: {bundle_dir}")
    if not stat.S_ISDIR(root_stat.st_mode):
        fail(f"bundle path is not a directory: {bundle_dir}")

    found_files: dict[str, Path] = {}
    for current, dirnames, filenames in os.walk(bundle_dir, topdown=True, followlinks=False):
        current_path = Path(current)
        # Sort for deterministic diagnostics.
        dirnames.sort()
        filenames.sort()
        for name in dirnames:
            full = current_path / name
            st = os.lstat(full)
            rel = full.relative_to(bundle_dir).as_posix()
            if stat.S_ISLNK(st.st_mode):
                fail(f"symlink not allowed in bundle: {rel}")
            if not stat.S_ISDIR(st.st_mode):
                fail(f"non-directory entry where directory expected: {rel}")
            if not _is_allowed_bundle_dir(rel):
                fail(f"disallowed directory in bundle: {rel}")
        for name in filenames:
            full = current_path / name
            st = os.lstat(full)
            rel = full.relative_to(bundle_dir).as_posix()
            if stat.S_ISLNK(st.st_mode):
                fail(f"symlink not allowed in bundle: {rel}")
            if not stat.S_ISREG(st.st_mode):
                fail(f"non-regular file not allowed in bundle: {rel}")
            if not _is_allowed_bundle_file(rel):
                fail(f"disallowed file in bundle: {rel}")
            found_files[rel] = full

    if "manifest.json" not in found_files:
        fail("bundle missing required manifest.json")
    if "dist/index.js" not in found_files:
        fail("bundle missing required dist/index.js")

    manifest_raw = found_files["manifest.json"].read_bytes()
    manifest_obj = parse_json_strict(manifest_raw.decode("utf-8"), "manifest.json")
    expected_entries = _parse_manifest_files(manifest_obj)

    disk_payload_files = set(found_files.keys()) - {"manifest.json"}
    manifest_files = set(expected_entries.keys())
    extra_on_disk = sorted(disk_payload_files - manifest_files)
    missing_on_disk = sorted(manifest_files - disk_payload_files)
    if extra_on_disk:
        fail(f"bundle contains files not listed in manifest.json: {extra_on_disk}")
    if missing_on_disk:
        fail(f"manifest.json lists missing bundle files: {missing_on_disk}")

    staged_main: Path | None = None
    staged_assets: Path | None = None
    if staging_dir is not None:
        (staging_dir / "dist").mkdir(parents=True, exist_ok=False)
        staged_assets = staging_dir / "assets"
        staged_assets.mkdir(parents=True, exist_ok=False)
        staged_main = staging_dir / "dist" / "index.js"

    verified_paths: list[str] = []
    for rel in sorted(expected_entries.keys()):
        expected_sha256, expected_size = expected_entries[rel]
        src = found_files[rel]
        # Read without following symlinks (defense against post-walk swap).
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(src, flags)
        except OSError as err:
            fail(f"failed to open bundle file {rel} safely: {err}")
        try:
            with os.fdopen(fd, "rb") as fh:
                data = fh.read()
        except OSError as err:
            fail(f"failed to read bundle file {rel}: {err}")
        if len(data) != expected_size:
            fail(f"size mismatch for {rel}: got {len(data)} bytes, manifest expects {expected_size}")
        digest = hashlib.sha256(data).hexdigest()
        if digest != expected_sha256:
            fail(f"sha256 mismatch for {rel}: got {digest}, manifest expects {expected_sha256}")
        if rel == "dist/index.js" and len(data) == 0:
            fail("dist/index.js must not be empty")
        if staging_dir is not None:
            if rel == "dist/index.js":
                assert staged_main is not None
                staged_main.write_bytes(data)
            else:
                assert rel.startswith("cli-assets/") and staged_assets is not None
                dest = staged_assets / rel.removeprefix("cli-assets/")
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
        verified_paths.append(rel)

    return verified_paths, staged_main, staged_assets


def assert_exact_template_config(config: dict[str, Any]) -> None:
    if "build" in config:
        fail("config template must not contain 'build'")
    if not strict_equal(config, TEMPLATE_BASE_CONFIG):
        fail(f"config template failed strict allowlist check: {_diff_summary(config, TEMPLATE_BASE_CONFIG)}")


def binding_names(config: dict[str, Any]) -> set[str]:
    """Names of the bindings of a Wrangler config, of whatever kind. `vars` are values and may differ: not among them."""
    names: set[str] = set()

    def walk(value: Any, listed: bool) -> None:
        if isinstance(value, list):
            for item in value:
                walk(item, True)
        elif isinstance(value, dict):
            name = value.get("binding", value.get("name") if listed else None)
            if isinstance(name, str):
                names.add(name)
            for item in value.values():
                walk(item, False)

    for key, value in config.items():
        if key not in ("vars", "env"):
            walk(value, False)
    return names


def assert_no_binding_missing(source_config: Path) -> None:
    """The template is what gets deployed: a binding only the source has would be missing at run time, with no error.

    One only the template has does no harm, and is what a rollback to an older source looks like: it is only said.
    """
    try:
        source = tomllib.loads(source_config.read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        # (the log is public, and an error's text may quote the file)
        fail(f"source Wrangler config cannot be read ({type(err).__name__})")
    ours, theirs = binding_names(TEMPLATE_BASE_CONFIG), binding_names(source)
    if theirs - ours:
        fail(f"bindings of the source that the template does not have: {', '.join(sorted(theirs - ours))}")
    print(f"The template has every binding of the source: {', '.join(sorted(theirs))}", flush=True)
    if ours - theirs:
        print(f"Bindings that this source does not use: {', '.join(sorted(ours - theirs))}", flush=True)


def assert_exact_rendered_config(
    config: dict[str, Any],
    *,
    expected_main: str,
    expected_assets_dir: str,
    account_id: str | None,
) -> None:
    if "build" in config:
        fail("rendered config must not contain 'build'")
    expected: dict[str, Any] = {
        **TEMPLATE_BASE_CONFIG,
        "main": expected_main,
        "assets": {
            "directory": expected_assets_dir,
            "binding": "CLI_ASSETS",
            "run_worker_first": True,
        },
    }
    if account_id is not None:
        if not ACCOUNT_ID_RE.fullmatch(account_id):
            fail("invalid Cloudflare account_id format")
        expected["account_id"] = account_id
    if not strict_equal(config, expected):
        fail(f"rendered config failed strict allowlist check: {_diff_summary(config, expected)}")


def _extract_host_from_route_or_url(raw: str) -> str | None:
    text = raw.strip()
    if not text:
        return None
    if "://" in text:
        parsed = urllib.parse.urlparse(text)
        host = parsed.hostname
    else:
        host = text.split("/", 1)[0]
    if not host:
        return None
    host = host.lower().rstrip(".")
    return host or None


def _rehost_zones(text: str, zones: dict[str, str]) -> str:
    for zone, theirs in zones.items():
        text = re.sub(rf"(?<![\w.-])((?:[\w-]+\.)*){re.escape(zone)}(?![\w-]|\.\w)", rf"\g<1>{theirs}", text)
    return text


def _load_deploy_py_clouds(deploy_py: Path) -> dict[str, Any]:
    if not deploy_py.is_file() or deploy_py.is_symlink():
        fail(f"cloud/deploy.py missing or symlink: {deploy_py}")
    tree = ast.parse(deploy_py.read_text(encoding="utf-8"), filename=str(deploy_py))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "CLOUDS":
                    try:
                        value = ast.literal_eval(node.value)
                    except (ValueError, SyntaxError) as err:
                        fail(f"could not parse CLOUDS from {deploy_py}: {err}")
                    if not isinstance(value, dict):
                        fail(f"CLOUDS in {deploy_py} must be a dict")
                    return value
    fail(f"CLOUDS definition not found in {deploy_py}")


def scan_existing_monoid_cloud(cloud_dir: Path = CLOUD_DIR) -> tuple[set[str], set[str]]:
    """Dynamically extract Worker names and hostnames/patterns from sibling Monoid Cloud configs."""
    worker_names = set(PROTECTED_WORKER_NAMES_FLOOR)
    hosts = set(PROTECTED_HOSTS_FLOOR)

    wrangler_files = sorted(cloud_dir.glob("wrangler*.jsonc"))
    if not wrangler_files:
        fail(f"collision scan found no cloud/wrangler*.jsonc files in {cloud_dir}")

    clouds = _load_deploy_py_clouds(cloud_dir / "deploy.py")
    zone_maps: list[dict[str, str]] = []
    for entry in clouds.values():
        if not isinstance(entry, dict):
            continue
        zones = entry.get("zones")
        if isinstance(zones, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in zones.items()):
            zone_maps.append(zones)
            for k, v in zones.items():
                hosts.add(k.lower().rstrip("."))
                hosts.add(v.lower().rstrip("."))
        for route in entry.get("api_routes", []) if isinstance(entry.get("api_routes"), list) else []:
            if isinstance(route, dict) and isinstance(route.get("pattern"), str):
                h = _extract_host_from_route_or_url(route["pattern"])
                if h:
                    hosts.add(h)
        api_vars = entry.get("api_vars")
        if isinstance(api_vars, dict):
            for val in api_vars.values():
                if isinstance(val, str):
                    for part in val.split(","):
                        if "://" in part:
                            h = _extract_host_from_route_or_url(part)
                            if h:
                                hosts.add(h)
                elif isinstance(val, dict):
                    for k, v in val.items():
                        for item in (k, v):
                            if isinstance(item, str) and "://" in item:
                                h = _extract_host_from_route_or_url(item)
                                if h:
                                    hosts.add(h)
        for guest in entry.get("guests", []) if isinstance(entry.get("guests"), list) else []:
            if isinstance(guest, dict):
                for val in guest.values():
                    if isinstance(val, str) and "://" in val:
                        h = _extract_host_from_route_or_url(val)
                        if h:
                            hosts.add(h)

    for cfg_path in wrangler_files:
        cfg = parse_jsonc_strict(cfg_path)
        name = cfg.get("name")
        if isinstance(name, str) and name.strip():
            worker_names.add(name.strip().lower())
        routes = cfg.get("routes")
        if isinstance(routes, list):
            for route in routes:
                pattern = route.get("pattern") if isinstance(route, dict) else route if isinstance(route, str) else None
                if not isinstance(pattern, str):
                    continue
                candidates = [pattern]
                for zones in zone_maps:
                    candidates.append(_rehost_zones(pattern, zones))
                for cand in candidates:
                    h = _extract_host_from_route_or_url(cand)
                    if h:
                        hosts.add(h)
        vars_obj = cfg.get("vars")
        if isinstance(vars_obj, dict):
            for val in vars_obj.values():
                if isinstance(val, str):
                    for part in val.split(","):
                        if "://" in part:
                            for cand in [part, *(_rehost_zones(part, z) for z in zone_maps)]:
                                h = _extract_host_from_route_or_url(cand)
                                if h:
                                    hosts.add(h)
                elif isinstance(val, dict):
                    for k, v in val.items():
                        for item in (k, v):
                            if isinstance(item, str) and "://" in item:
                                for cand in [item, *(_rehost_zones(item, z) for z in zone_maps)]:
                                    h = _extract_host_from_route_or_url(cand)
                                    if h:
                                        hosts.add(h)

    return worker_names, hosts


def _hosts_collide(candidate: str, existing: str) -> bool:
    cand = candidate.lower().rstrip(".")
    exist = existing.lower().rstrip(".")
    if cand == exist:
        return True
    if cand.startswith("*."):
        suffix = cand[1:]  # `.example.com`
        if exist.endswith(suffix) or exist == cand[2:]:
            return True
    if exist.startswith("*."):
        suffix = exist[1:]
        if cand.endswith(suffix) or cand == exist[2:]:
            return True
    return False


def assert_no_collision_with_monoid_cloud(config: dict[str, Any], cloud_dir: Path = CLOUD_DIR) -> None:
    existing_names, existing_hosts = scan_existing_monoid_cloud(cloud_dir)
    name = config.get("name")
    if not isinstance(name, str) or not name.strip():
        fail("config missing Worker name")
    lower_name = name.strip().lower()
    if lower_name in existing_names:
        fail(f"Worker name collides with existing Monoid Cloud Worker: {name}")
    if any(lower_name.startswith(prefix) for prefix in PROTECTED_WORKER_PREFIXES):
        fail(f"Worker name uses reserved Monoid Cloud prefix: {name}")

    routes = config.get("routes")
    if not isinstance(routes, list) or not routes:
        fail("config must define at least one explicit route")
    for route in routes:
        pattern = route.get("pattern") if isinstance(route, dict) else None
        if not isinstance(pattern, str):
            fail(f"invalid route entry: {route!r}")
        cand_host = _extract_host_from_route_or_url(pattern)
        if not cand_host:
            fail(f"could not extract hostname from route pattern: {pattern!r}")
        for protected in sorted(existing_hosts):
            if _hosts_collide(cand_host, protected):
                fail(f"route hostname {cand_host!r} collides with existing Monoid Cloud host {protected!r}")


def _http_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: int = 30,
) -> tuple[int, str, bytes]:
    req_headers = {"user-agent": USER_AGENT}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as err:
        resp = err
    with resp:
        content_type = resp.headers.get("content-type", "") if resp.headers else ""
        return resp.status, content_type, resp.read()


def cf_account_id(token: str) -> str:
    """Resolve the single Cloudflare account accessible by `token` without leaking credentials."""
    if not token:
        fail("CLOUDFLARE_API_TOKEN is required for non-dry-run deployment")
    reason = "unknown"
    for attempt in range(3):
        try:
            status, _, raw = _http_request(
                "https://api.cloudflare.com/client/v4/accounts",
                headers={"authorization": f"Bearer {token}"},
                timeout=30,
            )
        except (OSError, http.client.HTTPException):
            reason = "network error"
            status = 0
            raw = b""
        else:
            try:
                payload = json.loads(raw)
            except ValueError:
                payload = None
            if 200 <= status < 300 and isinstance(payload, dict) and payload.get("success") is True:
                result = payload.get("result")
                if not isinstance(result, list):
                    fail("Cloudflare /accounts returned non-list result")
                if len(result) != 1:
                    fail(f"expected exactly 1 Cloudflare account for token, got {len(result)}")
                acct = result[0].get("id") if isinstance(result[0], dict) else None
                if not isinstance(acct, str) or not ACCOUNT_ID_RE.fullmatch(acct):
                    fail("Cloudflare /accounts returned invalid account id")
                return acct
            reason = f"HTTP {status}"
            errors = payload.get("errors") if isinstance(payload, dict) else None
            codes = [e.get("code") for e in errors if isinstance(e, dict)] if isinstance(errors, list) else []
            retryable = (
                500 <= status < 600
                or CLOUDFLARE_FAILED_RE.search(raw.decode(errors="replace"))
                or any(CLOUDFLARE_FAILED_RE.search(f"[code: {code}]") for code in codes)
            )
            if not retryable:
                break
        if attempt < 2:
            # timer: retry transient Cloudflare API 5xx/network failure with bounded backoff
            time.sleep(5 * (attempt + 1))
    fail(f"Cloudflare GET /accounts failed ({reason})")


def check_app_monoid_build(expected_jwks_sha256: str | None = None) -> str:
    """Verify app.monoid.build healthz and JWKS endpoint (and hash equality after deploy)."""
    try:
        health_status, _, _ = _http_request(APP_HEALTHZ_URL, timeout=30)
    except (OSError, http.client.HTTPException) as err:
        fail(f"GET {APP_HEALTHZ_URL} failed: {err}")
    if health_status != 200:
        fail(f"GET {APP_HEALTHZ_URL} returned HTTP {health_status}, expected 200")

    try:
        jwks_status, _, jwks_raw = _http_request(APP_JWKS_URL, timeout=30)
    except (OSError, http.client.HTTPException) as err:
        fail(f"GET {APP_JWKS_URL} failed: {err}")
    if jwks_status != 200:
        fail(f"GET {APP_JWKS_URL} returned HTTP {jwks_status}, expected 200")
    jwks = parse_json_strict(jwks_raw.decode("utf-8"), APP_JWKS_URL)
    if not isinstance(jwks, dict) or not isinstance(jwks.get("keys"), list) or not jwks["keys"]:
        fail(f"{APP_JWKS_URL} did not return a non-empty JWKS 'keys' array")
    jwks_sha256 = hashlib.sha256(jwks_raw).hexdigest()
    if expected_jwks_sha256 is not None and jwks_sha256 != expected_jwks_sha256:
        fail(
            f"{APP_JWKS_URL} SHA-256 changed across deploy: "
            f"before={expected_jwks_sha256} after={jwks_sha256}"
        )
    return jwks_sha256


PROPAGATION_TIMEOUT_SECONDS = 300.0
PROPAGATION_INTERVAL_SECONDS = 10.0
PROPAGATION_MAX_ATTEMPTS = 30
CHECK_FAILURE_MAX_ATTEMPTS = 3


class _DomainNotReadyError(Exception):
    """Transport, TLS, or Cloudflare 5xx error indicating the custom domain is not ready yet."""


class _PostDeployCheckFailedError(Exception):
    """Non-5xx status or payload mismatch from a reachable endpoint after deploy."""


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


# Well-formed, signed by nobody: it can never sign anyone in.
SIGN_IN_PROBE_TOKEN = ".".join((
    _b64url(b'{"alg":"EdDSA","typ":"monoid-identity+jwt","kid":"deploy-check"}'),
    _b64url(b"{}"),
    _b64url(bytes(64)),
))


def _response_snippet(raw: bytes, limit: int = 160) -> str:
    text = re.sub(r"\s+", " ", raw.decode("utf-8", errors="replace")).strip()
    if len(text) > limit:
        text = text[:limit] + "..."
    return text or "<empty>"


def _fail_not_ready(label: str, last_error: str | None) -> None:
    fail(
        f"Worker `{WORKER_NAME}` 已经部署成功，但自定义域名 `{CUSTOM_DOMAIN}` 在 5 分钟内尚未就绪"
        f"（DNS/SSL 仍在生效中），请勿误判为未部署，请检查 Cloudflare Custom Domain 状态后复测。"
        f"最后探测失败：{label}: {last_error}"
    )


def _fail_check_failed(label: str, last_error: str | None) -> None:
    fail(
        f"新版本已在 `{CUSTOM_DOMAIN}` 上线，但部署后检查不通过：{label}（{last_error}）。"
        f"请立即排查该问题，或使用上一个正常的 `main` commit 重新触发 `deploy-link.yml`。"
    )


def _probe_with_propagation_retry(
    label: str,
    check_fn,
    *,
    max_attempts: int = PROPAGATION_MAX_ATTEMPTS,
    check_max_attempts: int = CHECK_FAILURE_MAX_ATTEMPTS,
    interval_seconds: float = PROPAGATION_INTERVAL_SECONDS,
    deadline: float | None = None,
) -> None:
    not_ready_attempts = 0
    check_fail_attempts = 0
    last_kind = "not_ready"
    last_error: str | None = None

    while True:
        try:
            check_fn()
            return
        except _PostDeployCheckFailedError as err:
            last_kind = "check_failed"
            last_error = str(err)
            check_fail_attempts += 1
            if check_fail_attempts >= check_max_attempts:
                break
        except (_DomainNotReadyError, OSError, http.client.HTTPException) as err:
            last_kind = "not_ready"
            last_error = str(err)
            not_ready_attempts += 1
            if not_ready_attempts >= max_attempts:
                break

        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            sleep_for = min(interval_seconds, remaining)
        else:
            sleep_for = interval_seconds
        # timer: wait for custom-domain readiness (~5m) or brief edge convergence (~30s)
        time.sleep(sleep_for)

    if last_kind == "check_failed":
        _fail_check_failed(label, last_error)
    _fail_not_ready(label, last_error)


def _probe_http(url: str, *, method: str = "GET", headers: dict[str, str] | None = None, body: bytes | None = None, timeout: int = 30) -> tuple[int, str, bytes]:
    try:
        status, content_type, raw = _http_request(url, method=method, headers=headers, body=body, timeout=timeout)
    except (OSError, http.client.HTTPException) as err:
        raise _DomainNotReadyError(str(err)) from err
    if 500 <= status < 600:
        raise _DomainNotReadyError(f"HTTP {status}: {_response_snippet(raw)}")
    return status, content_type, raw


def check_link_monoid_build(
    *,
    max_attempts: int = PROPAGATION_MAX_ATTEMPTS,
    check_max_attempts: int = CHECK_FAILURE_MAX_ATTEMPTS,
    interval_seconds: float = PROPAGATION_INTERVAL_SECONDS,
    timeout_seconds: float = PROPAGATION_TIMEOUT_SECONDS,
) -> None:
    deadline = time.monotonic() + timeout_seconds

    def req_timeout() -> int:
        remaining = deadline - time.monotonic()
        return max(1, min(30, int(remaining)))

    def check_healthz() -> None:
        status, _, raw = _probe_http(f"{LINK_BASE_URL}/healthz", timeout=req_timeout())
        if status == 404:
            raise _DomainNotReadyError(f"HTTP 404: {_response_snippet(raw)}")
        if status != 200:
            raise _PostDeployCheckFailedError(f"HTTP {status}, expected 200; body={_response_snippet(raw)}")
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError as err:
            raise _PostDeployCheckFailedError(f"HTTP 200 invalid JSON ({err}); body={_response_snippet(raw)}") from err
        if not isinstance(body, dict) or body.get("ok") is not True:
            raise _PostDeployCheckFailedError(f"HTTP 200 unexpected body: {_response_snippet(raw)}")

    def check_register_disabled() -> None:
        status, _, raw = _probe_http(
            f"{LINK_BASE_URL}/api/v1/auth/register",
            method="POST",
            headers={"content-type": "application/json"},
            body=b"{}",
            timeout=req_timeout(),
        )
        snippet = _response_snippet(raw)
        if status != 403:
            raise _PostDeployCheckFailedError(f"HTTP {status}, expected 403 password_auth_disabled; body={snippet}")
        if "password_auth_disabled" not in raw.decode("utf-8", errors="replace"):
            raise _PostDeployCheckFailedError(f"HTTP 403 missing password_auth_disabled; body={snippet}")

    def check_root_404_json() -> None:
        status, content_type, raw = _probe_http(f"{LINK_BASE_URL}/", timeout=req_timeout())
        snippet = _response_snippet(raw)
        if status != 404:
            raise _PostDeployCheckFailedError(f"HTTP {status}, expected 404 JSON; body={snippet}")
        if "application/json" not in content_type.lower():
            raise _PostDeployCheckFailedError(
                f"HTTP 404 expected JSON content-type, got {content_type!r}; body={snippet}"
            )
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except ValueError as err:
            raise _PostDeployCheckFailedError(f"HTTP 404 invalid JSON ({err}); body={snippet}") from err
        if not isinstance(parsed, dict):
            raise _PostDeployCheckFailedError(f"HTTP 404 expected JSON object; body={snippet}")

    def check_sign_in_keys() -> None:
        # An invalid token with an unknown key is refused (401) only after the Worker has read the keys. Until it can,
        # the answer is 503. The domain has answered before this check, so a 5xx here is not the domain's.
        try:
            status, _, raw = _probe_http(
                f"{LINK_BASE_URL}/api/v1/auth/monoid",
                method="POST",
                headers={"content-type": "application/json"},
                body=json.dumps({"identity_token": SIGN_IN_PROBE_TOKEN, "verifier": "A" * 43}).encode("utf-8"),
                timeout=req_timeout(),
            )
        except _DomainNotReadyError as err:
            raise _PostDeployCheckFailedError(f"{err}; the Worker cannot read {APP_JWKS_URL}") from err
        if status != 401:
            raise _PostDeployCheckFailedError(f"HTTP {status}, expected 401; body={_response_snippet(raw)}")

    _probe_with_propagation_retry(
        f"GET {LINK_BASE_URL}/healthz",
        check_healthz,
        max_attempts=max_attempts,
        check_max_attempts=check_max_attempts,
        interval_seconds=interval_seconds,
        deadline=deadline,
    )
    _probe_with_propagation_retry(
        f"POST {LINK_BASE_URL}/api/v1/auth/register",
        check_register_disabled,
        max_attempts=max_attempts,
        check_max_attempts=check_max_attempts,
        interval_seconds=interval_seconds,
        deadline=deadline,
    )
    _probe_with_propagation_retry(
        f"GET {LINK_BASE_URL}/",
        check_root_404_json,
        max_attempts=max_attempts,
        check_max_attempts=check_max_attempts,
        interval_seconds=interval_seconds,
        deadline=deadline,
    )
    _probe_with_propagation_retry(
        f"POST {LINK_BASE_URL}/api/v1/auth/monoid",
        check_sign_in_keys,
        max_attempts=max_attempts,
        check_max_attempts=check_max_attempts,
        # The Worker does not read the keys again within 10 seconds of a failure.
        interval_seconds=interval_seconds + 2.0,
        deadline=deadline,
    )


def run_wrangler(args: list[str], *, cwd: Path, env: dict[str, str]) -> str:
    if not WRANGLER_BIN.is_file() or not os.access(WRANGLER_BIN, os.X_OK):
        fail(f"pinned wrangler binary not found or not executable: {WRANGLER_BIN}")
    cmd = [str(WRANGLER_BIN), *args]
    for attempt in range(3):
        done = subprocess.run(cmd, cwd=cwd, env=env, text=True, capture_output=True)
        if done.returncode == 0:
            return done.stdout + done.stderr
        combined = done.stdout + done.stderr
        if not CLOUDFLARE_FAILED_RE.search(combined) or attempt == 2:
            print(combined, file=sys.stderr, flush=True)
            fail(f"wrangler {' '.join(args)} exited with status {done.returncode}")
        print(f"wrangler {' '.join(args)}: transient Cloudflare error, retrying", file=sys.stderr, flush=True)
        # timer: retry transient Cloudflare API 5xx error with bounded backoff
        time.sleep(5 * (attempt + 1))
    raise AssertionError("unreachable")


def build_rendered_config(
    template_path: Path,
    *,
    staged_main: Path,
    staged_assets: Path,
    account_id: str | None,
    cloud_dir: Path = CLOUD_DIR,
) -> dict[str, Any]:
    template = parse_jsonc_strict(template_path)
    assert_exact_template_config(template)
    assert_no_collision_with_monoid_cloud(template, cloud_dir)

    rendered = {
        **template,
        "main": str(staged_main.resolve()),
        "assets": {
            **template["assets"],
            "directory": str(staged_assets.resolve()),
        },
    }
    if account_id is not None:
        rendered["account_id"] = account_id

    assert_exact_rendered_config(
        rendered,
        expected_main=str(staged_main.resolve()),
        expected_assets_dir=str(staged_assets.resolve()),
        account_id=account_id,
    )
    assert_no_collision_with_monoid_cloud(rendered, cloud_dir)
    return rendered


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Guarded deploy for monoid-link-server Worker")
    what = parser.add_mutually_exclusive_group(required=True)
    what.add_argument("--bundle-dir", type=Path, help="Path to verified dist-bundle directory")
    what.add_argument("--check-source-bindings", type=Path, metavar="WRANGLER_TOML", help="Only check that the template has every binding of this config of the source")
    parser.add_argument("--config-template", default=DEFAULT_TEMPLATE, type=Path, help="Path to wrangler.jsonc template")
    parser.add_argument("--dry-run", action="store_true", help="Print rendered config and run wrangler deploy --dry-run")
    parser.add_argument("--verify-bundle-only", action="store_true", help="Verify bundle allowlist and manifest only")
    args = parser.parse_args(argv)

    if args.check_source_bindings is not None:
        assert_no_binding_missing(args.check_source_bindings)
        return 0

    bundle_dir = args.bundle_dir.resolve()
    if args.verify_bundle_only:
        verified, _, _ = validate_and_stage_bundle(bundle_dir, staging_dir=None)
        print(f"Verified bundle ({len(verified)} files): {', '.join(verified)}", flush=True)
        return 0

    with tempfile.TemporaryDirectory(prefix="monoid-link-deploy-") as tmp:
        staging_dir = Path(tmp)
        verified, staged_main, staged_assets = validate_and_stage_bundle(bundle_dir, staging_dir=staging_dir)
        assert staged_main is not None and staged_assets is not None
        print(f"Verified bundle ({len(verified)} files): {', '.join(verified)}", flush=True)

        if args.dry_run:
            rendered = build_rendered_config(
                args.config_template.resolve(),
                staged_main=staged_main,
                staged_assets=staged_assets,
                account_id=None,
                cloud_dir=CLOUD_DIR,
            )
            local_cfg = staging_dir / "wrangler.local.json"
            local_cfg.write_text(json.dumps(rendered, indent=2) + "\n", encoding="utf-8")
            print("=== Rendered Wrangler config (dry-run, no account_id) ===", flush=True)
            print(json.dumps(rendered, indent=2), flush=True)

            # Never pass Cloudflare credentials to wrangler during dry-run.
            dry_env = {
                k: v for k, v in os.environ.items()
                if k not in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL")
            }
            out_dir = staging_dir / "wrangler-out"
            print("=== Running pinned wrangler deploy --dry-run ===", flush=True)
            wrangler_out = run_wrangler(
                ["deploy", "--config", str(local_cfg), "--dry-run", "--outdir", str(out_dir)],
                cwd=staging_dir,
                env=dry_env,
            )
            print(wrangler_out, end="" if wrangler_out.endswith("\n") else "\n", flush=True)
            return 0

        token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        if not token:
            fail("CLOUDFLARE_API_TOKEN is required for deployment (pass --dry-run for local verification)")

        print("=== Pre-deploy checks on app.monoid.build ===", flush=True)
        pre_jwks_sha256 = check_app_monoid_build()
        print(f"Pre-deploy OK: {APP_HEALTHZ_URL}=200, jwks_sha256={pre_jwks_sha256}", flush=True)

        account_id = cf_account_id(token)
        rendered = build_rendered_config(
            args.config_template.resolve(),
            staged_main=staged_main,
            staged_assets=staged_assets,
            account_id=account_id,
            cloud_dir=CLOUD_DIR,
        )
        local_cfg = staging_dir / "wrangler.local.json"
        fd = os.open(local_cfg, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(rendered, fh, indent=2)
            fh.write("\n")

        deploy_env = {
            **os.environ,
            "CLOUDFLARE_API_TOKEN": token,
            "CLOUDFLARE_ACCOUNT_ID": account_id,
        }
        print(f"=== Deploying {WORKER_NAME} to {CUSTOM_DOMAIN} ===", flush=True)
        wrangler_out = run_wrangler(["deploy", "--config", str(local_cfg)], cwd=staging_dir, env=deploy_env)
        print(wrangler_out, end="" if wrangler_out.endswith("\n") else "\n", flush=True)

        print("=== Post-deploy checks ===", flush=True)
        post_jwks_sha256 = check_app_monoid_build(expected_jwks_sha256=pre_jwks_sha256)
        check_link_monoid_build()
        print(
            f"Post-deploy OK: {APP_HEALTHZ_URL}=200, jwks_sha256={post_jwks_sha256} (unchanged), "
            f"{LINK_BASE_URL} checks passed",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
