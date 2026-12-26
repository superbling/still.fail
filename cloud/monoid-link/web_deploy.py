#!/usr/bin/env python3
"""Checks and deploys https://monoid.link, the page people chat on without an account (Worker `monoid-link-web`).

Its source is public (`packages/link_web_app` of `AFK-surf/monoid-link-client`). `.github/workflows/deploy-link-web.yml`
builds it in a job without secrets, and deploys it in one that has the Cloudflare token and runs nothing of the source:

- `pack` (build job) writes the bundle: `worker/index.js`, `site/**`, and `manifest.json`, which names the commit and the
  size and SHA-256 of every file. The same commit gives the same manifest, so the manifest's own SHA-256 says which build
  somebody tried.
- `deploy` takes only what the manifest names, under the names allowed here, and writes the Wrangler config from CONFIG.
  The source chooses no Worker, host, binding or log: `check-source` stops the build when its config is not CONFIG. It
  must serve the exact page headers pinned here for the build in the manifest.
- After a deployment every file is read back and compared with the bundle. The page holds people's keys, so whatever
  is added to it on the way (Cloudflare can rewrite a page of a zone) would read their chats.
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any, NamedTuple

HERE = Path(__file__).resolve().parent

_SPEC = importlib.util.spec_from_file_location("monoid_link_deploy_shared", HERE / "deploy.py")
assert _SPEC and _SPEC.loader
shared = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(shared)
fail = shared.fail

HOST = "monoid.link"
SITE = f"https://{HOST}"
SERVER_HEALTH = "https://link.monoid.build/healthz"

CONFIG: dict[str, Any] = {
    "name": "monoid-link-web",
    "compatibility_date": "2026-09-08",
    "workers_dev": False,
    "preview_urls": False,
    "no_bundle": True,
    "routes": [{"pattern": HOST, "custom_domain": True}],
    "assets": {"binding": "ASSETS", "run_worker_first": True},
    # The server answers this entrypoint only to a Worker of the same account: it takes the visitor's address from it.
    "services": [
        {"binding": "MONOID_LINK_SERVER", "service": "monoid-link-server", "entrypoint": "WebProxyEntrypoint"},
    ],
    # What a visitor's address holds and which chat they open is not kept.
    "observability": {
        "enabled": True,
        "redact_query_string": True,
        "logs": {"enabled": True, "invocation_logs": False},
        "traces": {"enabled": False},
    },
}
# Keys that only a deployment needs: the source may leave them out.
ONLY_HERE = {"workers_dev", "preview_urls", "no_bundle"}

# Keep the previous policy for rollback during the switch to the standalone page.
PREVIOUS_CSP = (
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; "
    f"connect-src 'self' wss://{HOST}; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; "
    "base-uri 'self'; frame-ancestors 'none'"
)
PAGE_HEADERS = {
    "content-security-policy": (
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; style-src 'self'; "
        f"connect-src 'self' wss://{HOST}; img-src 'self' data:; font-src 'none'; object-src 'none'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'"
    ),
    "strict-transport-security": "max-age=31536000",
    # The secret of a link is after `#`, which no browser sends. The rest of the address stays here too.
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
}

COMMIT_RE = re.compile(r"[0-9a-f]{40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
# No name starts with `.` or `_`: Wrangler gives such files of a site a meaning (`.assetsignore`, `_redirects`,
# `_worker.js`). `_headers` is the one that this site has. None ends with `.`, which some systems leave out.
_NAME = r"[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?"
FILE_RE = re.compile(rf"worker/index\.js|site/_headers|site/(?:{_NAME}/)*{_NAME}")
NEEDED = {"worker/index.js", "site/index.html", "site/join.html"}

NAME_SECONDS = 20.0
READY_SECONDS = 300.0
RETRY_SECONDS = 5.0


class Bundle(NamedTuple):
    commit: str
    manifest_sha256: str
    files: dict[str, bytes]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def files_under(root: Path) -> dict[str, bytes]:
    """Every file under `root` by its relative path. A link could name a file of the machine, so it is refused."""
    found: dict[str, bytes] = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            fail(f"not a plain file: {rel}")
        if path.is_file():
            found[rel] = path.read_bytes()
    return found


def pack(dist: Path, worker: Path, commit: str, out: Path) -> Bundle:
    if not COMMIT_RE.fullmatch(commit):
        fail("the commit must be a 40-character lowercase hex SHA")
    files = {"worker/index.js": worker.read_bytes()}
    files.update({f"site/{rel}": data for rel, data in files_under(dist).items()})
    manifest = {
        "commit": commit,
        "files": {rel: {"bytes": len(data), "sha256": sha256(data)} for rel, data in files.items()},
    }
    out.mkdir(parents=True)
    for rel, data in files.items():
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        (out / rel).write_bytes(data)
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    return read_bundle(out)


def unpacked(data: bytes) -> bytes:
    """What a browser makes of a `.br` file, or nothing (Python has no Brotli, and Node is here for Wrangler)."""
    script = 'process.stdout.write(require("zlib").brotliDecompressSync(require("fs").readFileSync(0)))'
    env = {"PATH": os.environ.get("PATH", "")}
    return subprocess.run(["node", "-e", script], input=data, env=env, capture_output=True, check=False).stdout


def page_headers(files: dict[str, bytes]) -> dict[str, str]:
    """Pick one policy from the manifest-checked files, never from a live response."""
    name = "content-security-policy"
    static = re.findall(rb"^[ \t]*content-security-policy:[ \t]*([^\r\n]*)", files.get("site/_headers", b""), re.I | re.M)
    if len(static) != 1 or static[0] not in (PAGE_HEADERS[name].encode(), PREVIOUS_CSP.encode()):
        fail("expected exactly one approved content-security-policy in site/_headers")
    # Wrangler bundles the Worker's header pairs as string literals.
    worker = re.findall(rb'\[\s*"content-security-policy"\s*,\s*"([^"]*)"\s*\]', files["worker/index.js"], re.I)
    if worker != static:
        fail("the Worker does not say content-security-policy as in site/_headers")
    return {**PAGE_HEADERS, name: static[0].decode("ascii")}


def read_bundle(root: Path, expected_manifest: str = "") -> Bundle:
    files = files_under(root)
    raw = files.pop("manifest.json", None)
    if raw is None:
        fail("the bundle has no manifest.json")
    if expected_manifest and sha256(raw) != expected_manifest:
        fail(f"this is not the build that was tried: its manifest has SHA-256 {sha256(raw)}, not {expected_manifest}")
    manifest = shared.parse_json_strict(raw.decode("utf-8"), "manifest.json")
    named = manifest.get("files") if isinstance(manifest, dict) else None
    commit = manifest.get("commit") if isinstance(manifest, dict) else None
    if not isinstance(named, dict) or not isinstance(commit, str) or not COMMIT_RE.fullmatch(commit):
        fail("manifest.json must name the commit and the files")
    if set(named) != set(files):
        fail(f"the manifest and the bundle do not name the same files: {sorted(set(named) ^ set(files))}")
    if not NEEDED <= set(files):
        fail(f"missing from the bundle: {sorted(NEEDED - set(files))}")
    if len({rel.lower() for rel in files}) != len(files):
        fail("two names in the bundle differ only in case")
    for rel, data in files.items():
        if not FILE_RE.fullmatch(rel):
            fail(f"a file of this name is not deployed: {rel}")
        if not data:
            fail(f"an empty file: {rel}")
        if not shared.strict_equal(named[rel], {"bytes": len(data), "sha256": sha256(data)}):
            fail(f"not what the manifest says: {rel}")
        # Browsers get the packed file, and people read the plain one.
        if rel.endswith(".br") and unpacked(data) != files.get(rel.removesuffix(".br")):
            fail(f"not the plain file, packed: {rel}")
    for name, value in page_headers(files).items():
        if value.encode() not in files["worker/index.js"]:
            fail(f"the Worker does not say {name}: {value}")
    return Bundle(commit, sha256(raw), files)


def check_source(template: Path) -> None:
    """The source runs and tests its Worker with its own config, which has to be the one that is deployed."""
    theirs = shared.parse_jsonc_strict(template)
    for key in ("$schema", "main"):
        theirs.pop(key, None)
    if isinstance(theirs.get("assets"), dict):
        theirs["assets"].pop("directory", None)
    expected = {key: value for key, value in CONFIG.items() if key in theirs or key not in ONLY_HERE}
    if not shared.strict_equal(theirs, expected):
        fail(f"the source's Wrangler config is not the deployed one: {shared._diff_summary(theirs, expected)}")


def deploy(bundle: Bundle, *, dry_run: bool) -> None:
    env = {key: value for key, value in os.environ.items() if not key.startswith("CLOUDFLARE_")}
    with tempfile.TemporaryDirectory(prefix="monoid-link-web-") as tmp:
        stage = Path(tmp).resolve()
        for rel, data in bundle.files.items():
            (stage / rel).parent.mkdir(parents=True, exist_ok=True)
            (stage / rel).write_bytes(data)
        config = {
            **CONFIG,
            "main": str(stage / "worker" / "index.js"),
            "assets": {**CONFIG["assets"], "directory": str(stage / "site")},
        }
        args = ["deploy", "--config", str(stage / "wrangler.json")]
        if dry_run:
            args += ["--dry-run", "--outdir", str(stage / "out")]
        else:
            token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
            config["account_id"] = shared.cf_account_id(token)
            env |= {"CLOUDFLARE_API_TOKEN": token, "CLOUDFLARE_ACCOUNT_ID": config["account_id"]}
            until_right([server_is_up], seconds=0, now="Nothing was deployed.")
        (stage / "wrangler.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        print(shared.run_wrangler(args, cwd=stage, env=env), flush=True)
    if not dry_run:
        # timer: a new name takes some seconds to be in DNS, and a resolver asked before that says for half an hour that
        # there is none. So nothing here asks for monoid.link until then.
        time.sleep(NAME_SECONDS)
        until_right(
            [server_is_up, *site_checks(bundle.files)],
            seconds=READY_SECONDS,
            now="The new version is online all the same. To go back, deploy the commit that was there before.",
        )


class Wrong(Exception):
    """An answer that is not the expected one."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any) -> None:
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def get(url: str, encoding: str = "identity") -> tuple[int, http.client.HTTPMessage, bytes]:
    request = urllib.request.Request(url, headers={"user-agent": shared.USER_AGENT, "accept-encoding": encoding})
    try:
        answer = _opener.open(request, timeout=30)
    except urllib.error.HTTPError as err:
        answer = err
    with answer:
        return answer.status, answer.headers, answer.read()


def until_right(checks: list[Callable[[], None]], *, seconds: float, now: str) -> None:
    """Runs all checks, from the first one again after each wrong answer, until they pass in one go. For `seconds`: a new
    host has no certificate for some minutes, and while a new version spreads, the old one answers now and then."""
    deadline = time.monotonic() + seconds
    while True:
        try:
            for check in checks:
                check()
            return
        except (Wrong, OSError, http.client.HTTPException) as err:
            if time.monotonic() >= deadline:
                fail(f"{err}. {now}")
        # timer: Cloudflare does not say when a host or a version has reached every place
        time.sleep(RETRY_SECONDS)


def server_is_up() -> None:
    status, _, body = get(SERVER_HEALTH)
    if status != 200:
        raise Wrong(f"{SERVER_HEALTH} answered {status}: {body[:160]!r}")


def address(rel: str) -> tuple[str, str]:
    """Where the site serves a file of its folder, and the encoding to ask for."""
    name, encoding = (rel.removesuffix(".br"), "br") if rel.endswith(".br") else (rel, "identity")
    return {"index.html": "/", "join.html": "/join"}.get(name, f"/{name}"), encoding


# (path, status): the first three are the server's own answers. The others exist on the server and not here.
ANSWERS = (
    ("/healthz", 200),
    ("/api/v1/channels", 401),
    ("/v1/ws", 426),
    ("/v2/ws", 404),
    ("/cli/", 404),
    ("/internal/", 404),
    ("/api/v1/admin/", 404),
    ("/openapi.json", 404),
    ("/SKILL.md", 404),
)


def site_checks(files: dict[str, bytes]) -> list[Callable[[], None]]:
    expected_headers = page_headers(files)

    def answers(path: str, expected: int) -> Callable[[], None]:
        def check() -> None:
            status, _, body = get(SITE + path)
            if status != expected:
                raise Wrong(f"{path} answered {status}, not {expected}: {body[:160]!r}")

        return check

    def serves(rel: str, data: bytes) -> Callable[[], None]:
        path, encoding = address(rel)

        def check() -> None:
            status, headers, body = get(SITE + path, encoding)
            got = headers.get("content-encoding") or "identity"
            if status != 200 or got != encoding or body != data:
                raise Wrong(f"{path} ({encoding}) answered {status} with {len(body)} bytes ({got}) that are not {rel}")
            if path in ("/", "/join"):
                for name, value in expected_headers.items():
                    if headers.get_all(name) != [value]:
                        raise Wrong(f"{path} has {name}: {headers.get_all(name)}, not {value}")

        return check

    def goes_to_https() -> None:
        status, headers, _ = get(f"http://{HOST}/join")
        if status not in (301, 308) or headers.get("location") != f"{SITE}/join":
            raise Wrong(f"http://{HOST}/join answered {status} to {headers.get('location')}, not to https")

    return [
        *(answers(path, status) for path, status in ANSWERS),
        *(
            serves(rel.removeprefix("site/"), data)
            for rel, data in files.items()
            if rel.startswith("site/") and rel != "site/_headers"
        ),
        goes_to_https,
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Checks and deploys https://monoid.link")
    commands = parser.add_subparsers(dest="command", required=True)
    source = commands.add_parser("check-source", help="compare the source's Wrangler config with the deployed one")
    source.add_argument("template", type=Path)
    packing = commands.add_parser("pack", help="write the bundle of a build")
    packing.add_argument("--dist", type=Path, required=True)
    packing.add_argument("--worker", type=Path, required=True)
    packing.add_argument("--commit", required=True)
    packing.add_argument("--out", type=Path, required=True)
    deploying = commands.add_parser("deploy", help="deploy a bundle")
    deploying.add_argument("bundle", type=Path)
    deploying.add_argument("--manifest-sha256", default="", help="the build that was tried (needed to deploy)")
    deploying.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    if args.command == "check-source":
        check_source(args.template)
        return 0
    if args.command == "pack":
        bundle = pack(args.dist, args.worker, args.commit, args.out)
    else:
        if not args.dry_run and not SHA256_RE.fullmatch(args.manifest_sha256):
            fail("to deploy, give the SHA-256 of the manifest that was tried (a dry run prints it)")
        bundle = read_bundle(args.bundle, args.manifest_sha256)
        deploy(bundle, dry_run=args.dry_run)
        if not args.dry_run:
            print(f"{SITE} serves commit {bundle.commit}, every file as built", flush=True)
    print(f"manifest_sha256={bundle.manifest_sha256}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
