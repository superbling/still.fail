#!/usr/bin/env python3
"""Unit tests for cloud/monoid-link/tail_faults.py."""
from __future__ import annotations

import json
import unittest
from pathlib import Path
import sys
from unittest import mock

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import tail_faults  # noqa: E402


def _make_event(outcome: str, logs: list[list[str]], *, extra_secret: str = "SECRET_TOKEN") -> dict:
    return {
        "outcome": outcome,
        "event": {
            "request": {
                "url": f"https://link.monoid.build/api/v1/channels?tok={extra_secret}",
                "headers": {"authorization": f"Bearer {extra_secret}"},
            }
        },
        "exceptions": [{"name": "Error", "message": f"STACK_{extra_secret}"}],
        "logs": [{"message": m, "level": "error"} for m in logs],
    }


class FaultTailFilterTest(unittest.TestCase):
    def test_pretty_printed_multiline_4space_json_like_wrangler_4(self) -> None:
        ev1 = _make_event(
            "ok",
            [
                ["console log PRIVATE_BODY"],
                [
                    "monoid_link_fault at=2026-12-25T18:00:42.272Z route=auth.monoid "
                    "category=do_unavailable id=ab24fd93-e2e6-40e1-9d1a-81c8df522570 "
                    "version=19984d0b-2ea0-4f19-9139-998ecf1dab1f token=LEAKED extra=BAD "
                    "schema_from=1 schema_to=2"
                ],
            ],
        )
        ev2 = _make_event(
            "exception",
            [
                [
                    "monoid_link_recovered at=2026-12-25T18:01:00.000Z route=ws.connect "
                    "id=ab24fd93-e2e6-40e1-9d1a-81c8df522570 version=abc123 user=LEAK_USER"
                ]
            ],
        )
        stream = json.dumps(ev1, indent=4) + "\n" + json.dumps(ev2, indent=4) + "\n"
        lines: list[str] = []
        flt = tail_faults.FaultTailFilter(emit=lines.append)
        flt.feed_text(stream, final=True)
        out = "\n".join(lines) + "\n" + flt.summary_line(180)
        self.assertEqual(flt.events, 2)
        self.assertEqual(flt.faults, 1)
        self.assertEqual(flt.recovered, 1)
        self.assertEqual(flt.outcomes, {"ok": 1, "exception": 1})
        self.assertEqual(
            lines,
            [
                "monoid_link_fault at=2026-12-25T18:00:42.272Z route=auth.monoid "
                "category=do_unavailable id=ab24fd93-e2e6-40e1-9d1a-81c8df522570 "
                "version=19984d0b-2ea0-4f19-9139-998ecf1dab1f schema_from=1 schema_to=2",
                "monoid_link_recovered at=2026-12-25T18:01:00.000Z route=ws.connect "
                "id=ab24fd93-e2e6-40e1-9d1a-81c8df522570 version=abc123",
            ],
        )
        for forbidden in ("SECRET_TOKEN", "STACK_", "PRIVATE_BODY", "LEAKED", "BAD", "LEAK_USER"):
            self.assertNotIn(forbidden, out)
        self.assertEqual(
            flt.summary_line(180),
            "summary duration_s=180 events=2 faults=1 recovered=1 client_4xx=0 client_4xx_alerts=0 outcomes=ok:1,exception:1",
        )

    def test_single_line_and_chunked_splits_including_utf8_and_noise(self) -> None:
        ev1 = _make_event("ok", [["无关中文日志🔒", "monoid_link_fault at=bad;inject route=ok category=bad$char"]])
        ev2 = _make_event("exceededCpu", [["monoid_link_fault route=channels.append category=internal_error id=11111111-1111-4111-8111-111111111111 version=v1"]])
        ev3 = _make_event("ARBITRARY_SECRET_OUTCOME", [["unrelated"]])
        raw = (
            b"Successfully created tail, expires at ...\n"
            + json.dumps(ev1, ensure_ascii=False).encode("utf-8")
            + b"\n{not valid json noise}\n"
            + json.dumps(ev2, indent=4).encode("utf-8")
            + b"\ntrailing noise\n"
            + json.dumps(ev3).encode("utf-8")
        )
        lines: list[str] = []
        flt = tail_faults.FaultTailFilter(emit=lines.append)
        # Split into tiny 7-byte chunks to cut across braces, strings, and multibyte UTF-8.
        for i in range(0, len(raw), 7):
            flt.feed_bytes(raw[i : i + 7], final=False)
        flt.feed_bytes(b"", final=True)
        self.assertEqual(flt.events, 3)
        self.assertEqual(flt.faults, 2)
        self.assertEqual(flt.recovered, 0)
        self.assertEqual(flt.outcomes, {"ok": 1, "exceededCpu": 1, "unknown": 1})
        self.assertEqual(
            lines,
            [
                "monoid_link_fault route=ok",
                "monoid_link_fault route=channels.append category=internal_error id=11111111-1111-4111-8111-111111111111 version=v1",
            ],
        )
        summary = flt.summary_line(60)
        self.assertNotIn("ARBITRARY_SECRET_OUTCOME", summary)
        self.assertNotIn("bad;inject", "\n".join(lines))
        self.assertNotIn("bad$char", "\n".join(lines))
        self.assertEqual(
            summary,
            "summary duration_s=60 events=3 faults=2 recovered=0 client_4xx=0 client_4xx_alerts=0 outcomes=ok:1,exceededCpu:1,unknown:1",
        )

    def test_aggregates_sanitized_4xx_counts_and_alerts_without_per_request_lines(self) -> None:
        ev = _make_event(
            "ok",
            [
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=410 code=join_link_expired"],
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=410 code=join_link_expired"],
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=410 code=join_link_expired"],
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=426 code=cli_too_old"],
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=400 code=join_proof_invalid"],
                ["monoid_link_4xx method=POST path=/api/v1/channels/{id}/join status=400 code=join_proof_invalid"],
                ["monoid_link_4xx method=GET path=/api/v1/me status=401 code=unauthorized"],
                ["monoid_link_4xx method=PUT path=/api/v1/me/push-subscriptions/{device_id} status=400 code=invalid_args"],
                # Hostile or malformed lines must be dropped silently.
                ["monoid_link_4xx method=POST path=/api/v1/channels/11111111-1111-4111-8111-111111111111 status=404 code=not_found"],
                ["monoid_link_4xx method=POST path=/api/v1/me?tok=SECRET status=401 code=unauthorized"],
                ["monoid_link_4xx method=GET path=/api/v1/0123456789abcdef0123 status=404 code=not_found"],
                ["monoid_link_4xx method=GET path=/api/v1/abcdefghijklmnopqrstuvwxyz status=404 code=not_found"],
                ["monoid_link_4xx method=TRACE path=/api/v1/me status=401 code=unauthorized"],
                ["monoid_link_4xx method=GET path=/api/v1/me status=500 code=internal_error"],
                ["monoid_link_4xx method=GET path=/api/v1/me status=200 code=ok"],
                ["monoid_link_4xx method=GET path=/api/v1/me status=401 code=unauthorized extra=LEAK"],
                ["monoid_link_4xx method=GET path=/api/v1/me status=401 code=lin@example.com"],
            ],
        )
        lines: list[str] = []
        flt = tail_faults.FaultTailFilter(emit=lines.append)
        raw = json.dumps(ev, indent=4).encode("utf-8")
        for i in range(0, len(raw), 11):
            flt.feed_bytes(raw[i : i + 11], final=False)
        flt.feed_bytes(b"", final=True)
        # Never emits per-request 4xx lines.
        self.assertEqual(lines, [])
        self.assertEqual(
            flt.summary_line(300),
            "summary duration_s=300 events=1 faults=0 recovered=0 client_4xx=8 client_4xx_alerts=4 outcomes=ok:1",
        )
        self.assertEqual(
            flt.client_4xx_lines(),
            [
                "4xx_alert POST /api/v1/channels/{id}/join 400 join_proof_invalid × 2",
                "4xx_alert GET /api/v1/me 401 unauthorized × 1",
                "4xx_alert POST /api/v1/channels/{id}/join 426 cli_too_old × 1",
                "4xx POST /api/v1/channels/{id}/join 410 join_link_expired × 3",
                "4xx POST /api/v1/channels/{id}/join 400 join_proof_invalid × 2",
                "4xx PUT /api/v1/me/push-subscriptions/{device_id} 400 invalid_args × 1",
                "4xx GET /api/v1/me 401 unauthorized × 1",
                "4xx POST /api/v1/channels/{id}/join 426 cli_too_old × 1",
            ],
        )
        joined = "\n".join(flt.client_4xx_lines())
        for forbidden in ("11111111", "SECRET", "0123456789abcdef", "abcdefghijklmnopqrstuvwxyz", "LEAK", "lin@example.com"):
            self.assertNotIn(forbidden, joined)

    def test_zero_events_summary_distinguishes_quiet_tail(self) -> None:
        lines: list[str] = []
        flt = tail_faults.FaultTailFilter(emit=lines.append)
        flt.feed_bytes(b"Successfully created tail\n", final=True)
        self.assertEqual(lines, [])
        self.assertEqual(
            flt.summary_line(180),
            "summary duration_s=180 events=0 faults=0 recovered=0 client_4xx=0 client_4xx_alerts=0 outcomes=none",
        )

    def test_resolve_account_id_never_leaks_error_body(self) -> None:
        with mock.patch("urllib.request.urlopen", side_effect=OSError("raw_secret_account_body")):
            with self.assertRaises(RuntimeError) as ctx:
                tail_faults.resolve_account_id("fake-token")
            self.assertEqual(str(ctx.exception), "account lookup failed")


if __name__ == "__main__":
    unittest.main()
