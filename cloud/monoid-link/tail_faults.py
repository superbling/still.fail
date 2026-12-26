#!/usr/bin/env python3
"""Read-only, time-bounded tail filter for `monoid-link-server` fault lines.

Reads `wrangler tail monoid-link-server --format json` using a streaming JSONDecoder
(because wrangler 4.x emits pretty-printed 4-space-indented multi-line JSON objects,
not NDJSON). Discards stderr, request metadata, headers, IPs, bodies, exceptions, and
all unrelated console messages. Emits only regex-allowlisted `monoid_link_fault` /
`monoid_link_recovered` fields plus event/outcome summary counts.
"""
from __future__ import annotations

import argparse
import codecs
import json
import os
import re
import select
import signal
import subprocess
import sys
import time
import urllib.request
from typing import Callable, TextIO

ALLOW_KEYS = ("at", "route", "category", "id", "version", "schema_from", "schema_to")
VAL_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
CLIENT_4XX_KEYS = frozenset(("method", "path", "status", "code"))
CLIENT_4XX_METHODS = frozenset(("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "UNKNOWN"))
CLIENT_4XX_PATH_RE = re.compile(r"^(?:unknown|(?:/[A-Za-z0-9_{}.*-]+){1,8})$")
CLIENT_4XX_CODE_RE = re.compile(r"^[a-z0-9._-]{1,64}$")
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-")
LONG_HEX_RE = re.compile(r"[0-9a-fA-F]{16,}")
LONG_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{24,}")
ALLOWED_OUTCOMES = (
    "ok",
    "exception",
    "exceededCpu",
    "exceededMemory",
    "canceled",
    "scriptNotFound",
    "responseStreamDisconnected",
)
ALLOWED_OUTCOME_SET = frozenset(ALLOWED_OUTCOMES)
MAX_BUFFER_CHARS = 16 * 1024 * 1024


def _find_balanced_end(text: str) -> int | None:
    """Return index right after the matching outer '}' for text[0]=='{', or None if incomplete."""
    depth = 0
    in_str = False
    escaped = False
    for i, ch in enumerate(text):
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
    return None


def _parse_client_4xx(parts: list[str]) -> tuple[str, str, int, str] | None:
    if len(parts) != 5:
        return None
    kv: dict[str, str] = {}
    for tok in parts[1:]:
        if "=" not in tok:
            return None
        k, v = tok.split("=", 1)
        if k not in CLIENT_4XX_KEYS or k in kv:
            return None
        kv[k] = v
    if kv.keys() != CLIENT_4XX_KEYS:
        return None
    method = kv["method"]
    path = kv["path"]
    status_raw = kv["status"]
    code = kv["code"]
    if method not in CLIENT_4XX_METHODS:
        return None
    if not re.fullmatch(r"4\d\d", status_raw):
        return None
    if not CLIENT_4XX_CODE_RE.fullmatch(code):
        return None
    if not CLIENT_4XX_PATH_RE.fullmatch(path):
        return None
    if UUID_RE.search(path) or LONG_HEX_RE.search(path) or LONG_TOKEN_RE.search(path):
        return None
    return (method, path, int(status_raw), code)


def is_client_4xx_alert(status: int, code: str) -> bool:
    return (
        (status == 426 and code == "cli_too_old")
        or (status == 400 and code == "join_proof_invalid")
        or status == 401
    )


class FaultTailFilter:
    """Incremental parser for pretty-printed, single-line, or chunked JSON tail streams."""

    def __init__(self, emit: Callable[[str], None] | None = None) -> None:
        self._emit = emit or (lambda line: print(line, flush=True))
        self._utf8 = codecs.getincrementaldecoder("utf-8")(errors="ignore")
        self._decoder = json.JSONDecoder()
        self._buf = ""
        self.events = 0
        self.faults = 0
        self.recovered = 0
        self.outcomes: dict[str, int] = {}
        self.client_errors: dict[tuple[str, str, int, str], int] = {}

    def feed_bytes(self, data: bytes, final: bool = False) -> None:
        self.feed_text(self._utf8.decode(data, final=final), final=final)

    def feed_text(self, chunk: str, final: bool = False) -> None:
        if chunk:
            self._buf += chunk
        while True:
            idx = self._buf.find("{")
            if idx < 0:
                self._buf = ""
                return
            if idx > 0:
                self._buf = self._buf[idx:]
            try:
                obj, end = self._decoder.raw_decode(self._buf)
            except json.JSONDecodeError:
                close_end = _find_balanced_end(self._buf)
                if close_end is not None or final or len(self._buf) > MAX_BUFFER_CHARS:
                    # Complete-but-invalid brace block, EOF truncation, or oversized junk: drop '{' and keep scanning.
                    self._buf = self._buf[1:]
                    continue
                return
            self._buf = self._buf[end:]
            self._handle_event(obj)

    def _handle_event(self, ev: object) -> None:
        if not isinstance(ev, dict):
            return
        self.events += 1
        raw_outcome = ev.get("outcome")
        outcome = raw_outcome if isinstance(raw_outcome, str) and raw_outcome in ALLOWED_OUTCOME_SET else "unknown"
        self.outcomes[outcome] = self.outcomes.get(outcome, 0) + 1

        logs = ev.get("logs")
        if not isinstance(logs, list):
            return
        for entry in logs:
            if not isinstance(entry, dict):
                continue
            msgs = entry.get("message")
            if not isinstance(msgs, list):
                continue
            for m in msgs:
                if not isinstance(m, str):
                    continue
                parts = m.split()
                if not parts:
                    continue
                if parts[0] == "monoid_link_4xx":
                    parsed = _parse_client_4xx(parts)
                    if parsed is not None:
                        self.client_errors[parsed] = self.client_errors.get(parsed, 0) + 1
                    continue
                if parts[0] not in ("monoid_link_fault", "monoid_link_recovered"):
                    continue
                kind = parts[0]
                kv: dict[str, str] = {}
                for tok in parts[1:]:
                    if "=" not in tok:
                        continue
                    k, v = tok.split("=", 1)
                    if k in ALLOW_KEYS and VAL_RE.fullmatch(v):
                        kv[k] = v
                self._emit(" ".join([kind] + [f"{k}={kv[k]}" for k in ALLOW_KEYS if k in kv]))
                if kind == "monoid_link_fault":
                    self.faults += 1
                else:
                    self.recovered += 1

    def client_4xx_lines(self) -> list[str]:
        rows = sorted(
            self.client_errors.items(),
            key=lambda item: (-item[1], item[0][2], item[0][1], item[0][3], item[0][0]),
        )
        alerts = [
            f"4xx_alert {m} {p} {s} {c} × {n}"
            for (m, p, s, c), n in rows
            if is_client_4xx_alert(s, c)
        ]
        summary = [f"4xx {m} {p} {s} {c} × {n}" for (m, p, s, c), n in rows]
        return alerts + summary

    def summary_line(self, duration_s: int) -> str:
        order = (*ALLOWED_OUTCOMES, "unknown")
        items = [f"{k}:{self.outcomes[k]}" for k in order if self.outcomes.get(k, 0) > 0]
        outcome_str = ",".join(items) if items else "none"
        total_4xx = sum(self.client_errors.values())
        total_alerts = sum(n for (_, _, s, c), n in self.client_errors.items() if is_client_4xx_alert(s, c))
        return (
            f"summary duration_s={duration_s} events={self.events} "
            f"faults={self.faults} recovered={self.recovered} "
            f"client_4xx={total_4xx} client_4xx_alerts={total_alerts} outcomes={outcome_str}"
        )


def resolve_account_id(token: str) -> str:
    """Resolve the single accessible Cloudflare account ID in memory without printing raw responses."""
    try:
        req = urllib.request.Request(
            "https://api.cloudflare.com/client/v4/accounts?page=1&per_page=5",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        accts = [
            a.get("id", "")
            for a in data.get("result", [])
            if isinstance(a, dict) and re.fullmatch(r"[0-9a-f]{32}", a.get("id", ""))
        ]
    except Exception:
        raise RuntimeError("account lookup failed") from None
    if len(accts) != 1:
        raise RuntimeError(f"expected 1 accessible Cloudflare account, got {len(accts)}")
    return accts[0]


def run_tail(duration_s: int, wrangler_bin: str, worker_name: str, out: TextIO | None = None) -> int:
    stream = out or sys.stdout
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise RuntimeError("CLOUDFLARE_API_TOKEN is required")
    account_id = resolve_account_id(token)

    env = os.environ.copy()
    env["CLOUDFLARE_ACCOUNT_ID"] = account_id

    proc = subprocess.Popen(
        [wrangler_bin, "tail", worker_name, "--format", "json"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
    )
    assert proc.stdout is not None
    fd = proc.stdout.fileno()
    flt = FaultTailFilter(emit=lambda line: print(line, file=stream, flush=True))
    deadline = time.monotonic() + duration_s

    try:
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            rlist, _, _ = select.select([fd], [], [], min(rem, 1.0))
            if not rlist:
                if proc.poll() is not None:
                    break
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            flt.feed_bytes(chunk, final=False)
        flt.feed_bytes(b"", final=True)
    finally:
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()

    rc = proc.returncode
    if time.monotonic() < deadline and rc not in (0, -signal.SIGTERM, None):
        raise RuntimeError(f"wrangler tail exited early with status {rc}")
    print(flt.summary_line(duration_s), file=stream, flush=True)
    for line in flt.client_4xx_lines():
        print(line, file=stream, flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Sanitized bounded fault tail for monoid-link-server")
    ap.add_argument("--duration", type=int, required=True, help="Seconds to stream (30-600)")
    ap.add_argument("--wrangler", default="cloud/node_modules/.bin/wrangler")
    ap.add_argument("--worker", default="monoid-link-server")
    args = ap.parse_args()
    if args.duration < 30 or args.duration > 600:
        sys.exit("duration must be an integer between 30 and 600")
    try:
        return run_tail(args.duration, args.wrangler, args.worker)
    except RuntimeError as err:
        sys.exit(str(err))


if __name__ == "__main__":
    raise SystemExit(main())
