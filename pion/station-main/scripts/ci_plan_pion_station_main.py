#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-station-main.yml`.

Given newline-separated (or `--nul`) changed repo-relative paths on stdin, emits
`key=true|false` lines (plus `portable_targets=<json>`) for `GITHUB_OUTPUT`:

  c_shims             Linux C11 tests (in pion-main-unit) + c-sys-shims-{macos,windows} (also diff-scoped on `main`)
  main_unit           gen-i18n, codecgen, pion/station-main fmt/check/test
  test_harness        pion/station-test-harness --all (linux-x64)
  host_unit           station-host (codecgen check, pion/station-host fmt + non-sessions/upkeep unit tests, slab RSS, CLI/lifecycle, live-peers)
  host_upkeep         station-host-upkeep (host_mesh/host_upkeep/host_connects unit tests + host_upkeep/connects/devices/mesh/vault/plugins/runtime/streams/hub_rig contracts)
  host_portable_x64   station-host-portable (linux-x64, incl. real-binary E2E gate)
  host_portable_arm64 station-host-portable (linux-arm64)
  host_e2e            station-host-e2e shards (faults, moves, blackbox-0, blackbox-1, blackbox-2)
  host_token          station-host-token (claude-token-e2e + 12 workspace member suites + the member routes' matrix + rows_parity's comparer + the
                      real client core against the host, tests/e2e/core-station.test.ts)
  host_engines        station-host-engines (cross-engine handover/move/stall suites)
  host_rows_parity    station-host-rows-parity (Node vs Pion rows_parity side-by-side and handover suites)
  launcher_guards       Run the launcher checks when their inputs change or the harness runs
  host_linux_bin_cache  Run station-host-linux-bin alone on push: main to refresh its shared CAS slot when no consumer runs
  portable_targets    JSON array of targets for station-host-portable matrix

Modes:
  --all         Enable every key (workflow_dispatch default or git diff fallback).
  --pr          Pull-request fast tiering: defer heavy upkeep/e2e/portable/token/engines/rows-parity/c-shims to merge_group unless directly touched.
  --queue-only  Diff-scoped queue-only suites (workflow_dispatch scope=queue-only): exact merge_group \\ pr complement.
  --schedule    Daily idle skip: skip if a full-pass main push/schedule succeeded at HEAD within 5 days.
  --main        Plan a push to main using merge_group/PR tree_id evidence + main baseline diff + 4h rolling CAS cache freshness.
  (default)     Scope all keys to the diff (used by merge_group and non-PR branch runs).
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import cache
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

ALL_BOOL_KEYS = (
    "c_shims",
    "main_unit",
    "test_harness",
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
    "host_rows_parity",
)

ALL_WORK_KEYS = (
    "main_unit",
    "test_harness",
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
    "host_rows_parity",
)

HOST_RUNTIME_KEYS = (
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
    "host_rows_parity",
)

HOST_MAIN_RUNTIME_KEYS: tuple[str, ...] = tuple(k for k in HOST_RUNTIME_KEYS if k != "host_upkeep")

NODE_HOST_KEYS: tuple[str, ...] = (
    "host_unit",
    "host_portable_x64",
    "host_e2e",
    "host_token",
    "host_engines",
    "host_rows_parity",
)

C_SHIM_PREFIXES = (
    "pion/station/packages/host_shim/native/",
    "pion/station-main/packages/station_sys/native/",
)

C_SHIM_EXACT = frozenset({
    ".github/workflows/pion-station-main.yml",
    "pion/station-main/scripts/ci_plan_pion_station_main.py",
})

WORKFLOW_WIDE_EXACT = frozenset({
    ".github/workflows/pion-station-main.yml",
    "pion/station-main/scripts/ci_plan_pion_station_main.py",
    "pion/station/TOOLCHAIN",
    "pion/station/scripts/ensure-pionc.sh",
})

SHARED_STATION_PREFIXES = (
    "pion/station/packages/",
    "pion/rules/packages/",
    "pion/sched/packages/sched_core/",
    "pion/base/packages/base_codec/",
)
# The manifests of the workspaces those packages sit in: pionc resolves their `workspace = true` entries through them.
SHARED_STATION_MANIFESTS = frozenset({
    "pion/station/pion.toml",
    "pion/base/pion.toml",
})

# Packages only the station host links (host_plugins, the example its tests run, host_sessions' scheduler): a change
# runs the host's jobs, as its own source does; their tests run in their own workspace's workflow.
HOST_ONLY_SHARED_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
    "pion/plugin_sdk/examples/tool_linear_demo/manifest.json",
    "pion/sched/packages/sched_core/",
    "pion/sched/packages/sched_plugin/",
    "pion/sched/pion.toml",
    "pion/plugin_registry/pion.toml",
    # (pion/base's line framing, which host_connects links; under CORE_E2E_PREFIXES too, for the client core)
    "pion/base/packages/wire/",
)

CODECGEN_RT_PREFIX = "pion/tools/codecgen/packages/codecgen_rt/"
# (pionc reads it as it resolves the host's path dependency on codecgen_rt)
CODECGEN_WORKSPACE_MANIFEST = "pion/tools/codecgen/pion.toml"

SHELL_NATIVE_PREFIXES = (
    "client/shell/",
    "libs/mesh-transport/",
    "vendor/",
)

SHELL_NATIVE_EXACT = frozenset({
    "client/Cargo.toml",
    "client/Cargo.lock",
    "scripts/native.ts",
    "scripts/acquire-shell-station.sh",
    "scripts/wait-shell.sh",
})

STATION_I18N_EXACT = frozenset({
    "client/i18n/catalog/zh/station.json",
    "client/i18n/catalog/zh-TW/station.json",
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/ja/station.json",
    "client/i18n/catalog/ko/station.json",
    "client/i18n/catalog/zh/station.refused.json",
    "client/i18n/catalog/zh-TW/station.refused.json",
    "client/i18n/catalog/en/station.refused.json",
    "client/i18n/catalog/ja/station.refused.json",
    "client/i18n/catalog/ko/station.refused.json",
    "client/i18n/brand.ts",
})

HOST_UNIT_TESTS_EXACT = frozenset({
    "pion/station-host/tests/events.mjs",
    "pion/station-host/tests/cards.mjs",
    "pion/station-host/tests/uploads.mjs",
    "pion/station-host/tests/lifecycle.mjs",
    "pion/station-host/tests/log_stall.mjs",
    "pion/station-host/tests/slack_cards.mjs",
    "pion/station-host/tests/peers.mjs",
    "pion/station-host/tests/plugin_mcp.mjs",
    "pion/station-host/tests/rig_tunnel.mjs",
    "pion/station-host/tests/r2-regressions.test.ts",
    "pion/station-host/tests/e2e/live-hooks-parity.test.ts",
    "pion/station-host/tests/e2e/builders-carry-permit-parity.test.ts",
    "pion/station-host/tests/e2e/launcher-install-guards-parity.test.ts",
    "pion/station-host/tests/e2e/live-accounts-handover.test.ts",
    "pion/station-host/tests/e2e/live-p5-3.test.ts",
    "station/test/handoff-chat-tables.test.ts",
    "station/test/mb-admin-cli.test.ts",
    "station/test/mb-station-e2e.test.ts",
    "station/test/sessions-host-ops.json",
})

HOST_ENGINES_TESTS_EXACT = frozenset({
    "pion/station-host/tests/e2e/all-runtimes-handover.test.ts",
    "pion/station-host/tests/e2e/hermes-conversation-gone.test.ts",
    "pion/station-host/tests/e2e/cmft-handover-mcp.test.ts",
    "pion/station-host/tests/e2e/cross-engine-handover.test.ts",
    "pion/station-host/tests/e2e/cross-engine-move.test.ts",
    "pion/station-host/tests/e2e/cross-engine-move-items.test.ts",
    "pion/station-host/tests/e2e/cross-engine-front.test.ts",
    "pion/station-host/tests/e2e/cross-engine-front-stall.test.ts",
    "pion/station-host/tests/e2e/inbound-taken-engines.test.ts",
    "pion/station-host/tests/e2e/launcher-no-node.test.ts",
    "pion/station-host/tests/e2e/whole-move-workspaces.test.ts",
    "pion/station-host/tests/e2e/waiting-timers-handover.test.ts",
    "pion/station-host/tests/e2e/warm-runners-handover.test.ts",
})

HOST_ROWS_PARITY_TESTS_EXACT = frozenset({
    "pion/station-host/tests/e2e/rows-parity.test.ts",
    "pion/station-host/tests/e2e/rows-parity-handover.test.ts",
})

HOST_TOKEN_TESTS_EXACT = frozenset({
    "station/side/claude-token-e2e.ts",
    "pion/station-host/tests/e2e/member-route-matrix-parity.test.ts",
    "pion/station-host/tests/e2e/member-routes-by-node.json",
    "pion/station-host/tests/e2e/member-routes-pion-only.json",
    "pion/station-host/tests/e2e/overview-workspaces.test.ts",
    "pion/station-host/tests/e2e/drive-members.test.ts",
    "pion/station-host/tests/e2e/members-copies-move-drive.test.ts",
    "pion/station-host/tests/e2e/member-reads.test.ts",
    "pion/station-host/tests/e2e/passwords.test.ts",
    "pion/station-host/tests/e2e/settings-members.test.ts",
    "pion/station-host/tests/e2e/member-workspaces.test.ts",
    "pion/station-host/tests/e2e/member-archive-infer.test.ts",
    "pion/station-host/tests/e2e/hub-actions.test.ts",
    "pion/station-host/tests/e2e/projects-members.test.ts",
    "pion/station-host/tests/e2e/ops-members.test.ts",
    "pion/station-host/tests/e2e/org-oneway-ctrl-relay.test.ts",
    "pion/station-host/tests/e2e/machine-sessions.test.ts",
    "pion/station-host/tests/e2e/rows-parity-compare.test.ts",
    "pion/station-host/tests/e2e/lock-logins-parity.test.ts",
    "pion/station-host/tests/e2e/profiles-residual-parity.test.ts",
    "pion/station-host/tests/r5-astra-regressions.test.mjs",
})

# The real client core against the host (tests/e2e/core-station.test.ts in station-host-token): the core's own sources,
# natives and lockfile, the base packages it links beyond base_codec, and the header the core answers.
CORE_E2E_EXACT = frozenset({
    "pion/station-host/tests/e2e/core-station.test.ts",
    "pion/station-host/tests/e2e/core-local.test.ts",
    "pion/station-host/tests/e2e/core-station-harness.ts",
    "pion/client-core/test/fb241-core-pion-e2e.test.mjs",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/client-core/packages/core_abi/native/core_api.h",
})

CORE_E2E_PREFIXES = (
    "pion/client-core/packages/",
    "pion/base/packages/",
)

# Standalone test/benchmark/CLI leaf packages under pion/client-core/packages/ outside core_runtime's
# transitive dependency closure (guarded by anti-drift test against pion.toml manifests).
CORE_E2E_NON_RUNTIME_PACKAGES = (
    "pion/client-core/packages/alloc_gate/",
    "pion/client-core/packages/live_shell_smoke/",
    "pion/client-core/packages/core_gate/",
    "pion/client-core/packages/gate_session/",
    "pion/client-core/packages/pc_alloc_gate/",
    "pion/client-core/packages/sqlite_shell/",
)

HOST_E2E_ONLY_EXACT = frozenset({
    "station/test/mb-fault-lock-and-mesh.test.ts",
    "station/test/mb-fault-net-and-backpressure.test.ts",
    # (the Hub OPEN contract the client core is held to as well, which hub-streams.test.ts sends the station)
    "pion/client-core/test/fixtures/hub-open.json",
    "pion/station-host/tests/e2e/awake-holder-ends.test.ts",
    "pion/station-host/tests/e2e/chat-handover-opener.test.ts",
    "pion/station-host/tests/e2e/chat-handover-told.test.ts",
    "pion/station-host/tests/e2e/chat-handover-usage.test.ts",
    "pion/station-host/tests/e2e/opener-notice-owed.test.ts",
    "pion/station-host/tests/e2e/cmft-auto-tiers.test.ts",
    "pion/station-host/tests/e2e/cmft-dispatch.test.ts",
    "pion/station-host/tests/e2e/cmft-v2-lifecycle.test.ts",
    "pion/station-host/tests/e2e/colab-mesh-and-credential-lease.test.ts",
    "pion/station-host/tests/e2e/comma-control-plane.test.ts",
    "pion/station-host/tests/e2e/comma-relay.test.ts",
    "pion/station-host/tests/e2e/comma-worker.test.ts",
    "pion/station-host/tests/e2e/connect-directory.test.ts",
    "pion/station-host/tests/e2e/connect-peer-platform.test.ts",
    "pion/station-host/tests/e2e/connect-peer-rpcs.test.ts",
    "pion/station-host/tests/e2e/connects-relay.test.ts",
    "pion/station-host/tests/e2e/connects-routes.test.ts",
    "pion/station-host/tests/e2e/copies-deleted-chats.test.ts",
    "pion/station-host/tests/e2e/copies-handoff.test.ts",
    "pion/station-host/tests/e2e/copies-named-data.test.ts",
    "pion/station-host/tests/e2e/dirsync-legacy-v1.test.ts",
    "pion/station-host/tests/e2e/dirsync-remote-task.test.ts",
    "pion/station-host/tests/e2e/drive-transfers-stations.test.ts",
    "pion/station-host/tests/e2e/extreme-env-budget.test.ts",
    "pion/station-host/tests/e2e/fault-move-and-connects.test.ts",
    "pion/station-host/tests/e2e/fault-replica-retire-faults.test.ts",
    "pion/station-host/tests/e2e/fault-replica-retire-move.test.ts",
    "pion/station-host/tests/e2e/fault-replica-retire.test.ts",
    "pion/station-host/tests/e2e/fault-runtimes-and-lend.test.ts",
    "pion/station-host/tests/e2e/group-worker.test.ts",
    "pion/station-host/tests/e2e/hub-fanout-sleep.test.ts",
    "pion/station-host/tests/e2e/hub-streams.test.ts",
    "pion/station-host/tests/e2e/inbound-taken-routed.test.ts",
    "pion/station-host/tests/e2e/managed-mcp.test.ts",
    "pion/station-host/tests/e2e/member-parity-final.test.ts",
    "pion/station-host/tests/e2e/memory-sync.test.ts",
    "pion/station-host/tests/e2e/mesh-directory.test.ts",
    "pion/station-host/tests/e2e/multi-account-live.test.ts",
    "pion/station-host/tests/e2e/multi-workspace-agents-live.test.ts",
    "pion/station-host/tests/e2e/org-oneway-ctrl.test.ts",
    "pion/station-host/tests/e2e/peer-pool-live.test.ts",
    "pion/station-host/tests/e2e/plugins-hub-sync.test.ts",
    "pion/station-host/tests/e2e/plugins-install-sched.test.ts",
    "pion/station-host/tests/e2e/rescue.test.ts",
    "pion/station-host/tests/e2e/scheduling-policy-stations.test.ts",
    "pion/station-host/tests/e2e/steady-mesh-budget.test.ts",
    "pion/station-host/tests/e2e/vault-plain.test.ts",
    "pion/station-host/tests/e2e/ways-told.test.ts",
    "pion/station-host/tests/e2e/whole-move.test.ts",
    "pion/station-host/tests/e2e/writes-once-restart.test.ts",
    "pion/station-host/tests/e2e/xshare-caller-transport.test.ts",
    "pion/station-host/tests/e2e/xshare-workspaces.test.ts",
})

# The Pion core the side scripts drive (e2e/pion-core-driver.ts: login-peer-e2e.ts in the real-binary gate,
# claude-token-e2e.ts in station-host-token): the driver, the client files it imports, the script that builds the
# core's stdio driver, the compiler it is built with (pion/app/TOOLCHAIN) and the natives only that driver links (the rest of the core is the core-station suite's).
SIDE_CORE_EXACT = frozenset({
    "e2e/pion-core-driver.ts",
    "client/client-auth.ts",
    "client/delta-apply.ts",
    "pion/client-core/scripts/build-e2e-stdio.sh",
    "pion/app/TOOLCHAIN",
    "pion/client-core/packages/core_runtime/native/core_runtime_stdio.c",
    "pion/client-core/packages/core_runtime/native/core_secure_e2e.c",
})

REAL_E2E_EXACT = frozenset({
    "station/side/login-peer-e2e.ts",
    "station/side/multi-workspace-lock-e2e.ts",
    "scripts/pion-station-e2e-gate.mjs",
    "station/test/mb-admin-cli.test.ts",
    "station/test/mb-fault-lock-and-mesh.test.ts",
    "station/test/mb-fault-net-and-backpressure.test.ts",
})

DOC_BASENAMES = frozenset({"AGENTS.md", "CLAUDE.md", "README.md"})


def is_doc_only(path: str) -> bool:
    base = path.rsplit("/", 1)[-1]
    return base in DOC_BASENAMES


def is_test_source(path: str) -> bool:
    return path.endswith(("_test.pion", "_test.c"))


def c_shims_changed(paths: list[str]) -> bool:
    for raw in paths:
        p = raw.strip()
        if not p:
            continue
        if p in C_SHIM_EXACT or p.startswith(C_SHIM_PREFIXES):
            return True
    return False


def _is_workflow_wide(path: str) -> bool:
    return (
        path in WORKFLOW_WIDE_EXACT
        or path.startswith(".github/actions/pion-cas/")
        or path.startswith(".github/actions/ensure-sqlite-dev/")
    )


# The static guards' own inputs: launcher-guards-and-harness checks them on every event by LAUNCHER_INPUT (`guards` on
# `push: main`) and no other job reads them, so they open no group on `push: main`, as plan_paths() opens none on a
# pull request or in the merge queue. A host or harness test that read them would run on `push: main` alone: the
# guards stay in station/test/w10-0-station-pion-guards.test.ts.
GUARD_ONLY_EXACT: tuple[str, ...] = (
    "scripts/check.sh",
    "scripts/mesh-base.ts",
    "scripts/i18n-words.ts",
    "pion/app/scripts/check-hygiene.sh",
    "station/test/w10-0-station-pion-guards.test.ts",
)

# Extra inputs checked on `push: main` beyond branch diff rules (dependencies, lockfiles, actions, native helpers,
# and guard scripts). Unmapped non-doc paths also fail open to all work keys on `push: main`.
MAIN_INPUTS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("station/native/mesh/", "station/native/rescue/", "station/test/archive-rs/"),
     HOST_RUNTIME_KEYS),
    ((".node-version", "station/package.json", "station/pnpm-lock.yaml",
      ".github/actions/node/", ".github/actions/setup/", ".github/actions/apt/", ".github/actions/linux-linker/",
      "scripts/with-timeout.sh", "scripts/native-handoff.mjs"),
     ALL_WORK_KEYS),
    (("pion/station/pion.lock", "pion/base/pion.lock", "pion/rules/pion.lock", "pion/rules/pion.toml",
      "pion/sched/pion.lock", "pion/plugin_registry/pion.lock", "pion/plugin_sdk/pion.lock",
      "pion/plugin_sdk/pion.toml"),
     ALL_WORK_KEYS),
    (("pion/plugin_sdk/examples/connect_echo_demo/manifest.json",
      "pion/plugin_sdk/examples/hook_audit/manifest.json",
      "pion/plugin_sdk/examples/chat_relay_demo/manifest.json",
      "pion/plugin_sdk/examples/chat_store_demo/manifest.json",
      "pion/plugin_sdk/examples/kv_counter/manifest.json",
      "pion/plugin_sdk/examples/provider_cred_demo/manifest.json",
      "pion/plugin_sdk/examples/provider_stt_batch_demo/manifest.json",
      "pion/plugin_sdk/examples/provider_stt_stream_demo/manifest.json",
      "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json",
      "pion/plugin_sdk/examples/tool_crypto_demo/manifest.json"),
     ("host_unit", "host_upkeep", "host_e2e")),
    (GUARD_ONLY_EXACT,
     ()),
    (("scripts/gen-pion-i18n.mjs", "scripts/git-history.sh", "scripts/git-sparse-expand.sh"),
     ("main_unit",)),
    (("scripts/station-bundle.sh",),
     ("host_upkeep",)),
    (("scripts/delta.ts", "scripts/delta-fast.c", "scripts/release-sign.ts",
      "scripts/release-included.ts", "scripts/changelog.ts"),
     ("host_e2e",)),
    (("scripts/ci-timeouts.py",),
     ("main_unit",)),
    (("cloud/test/dev.ts", "cloud/test/harness.ts", "cloud/test/bundles.ts"),
     ("host_portable_x64", "host_token")),
    (("pion/app/native/",),
     ("host_unit", "host_token")),
    (("pion/station-host/tests/ci-tap-suites.mjs", "pion/station-host/tests/ci-tap-suites.json"),
     ("host_unit", "host_e2e", "host_token", "host_engines", "host_rows_parity")),
    (("package.json",),
     ("test_harness", "host_unit", "host_portable_x64", "host_e2e", "host_token", "host_engines", "host_rows_parity")),
    (("pnpm-lock.yaml", "cloud/package.json", "cloud/pnpm-lock.yaml", "cloud/patches/"),
     ("host_portable_x64", "host_token")),
    (("shared/shapes/",),
     NODE_HOST_KEYS),
    (("pion/rules/js/", "client/i18n/notice-code.ts", "client/i18n/notice-edit-vectors.json",
      "station/test/setup-env.mjs", "station/test/fixtures/reader-serve/golden.json",
      "station/test/reference/"),
     NODE_HOST_KEYS),
    (("station/test/notice-bodies.json",),
     ("main_unit",)),
    (("station/test/front-wire-golden.json", "station/test/replica-patch-golden.json"),
     ("host_upkeep",)),
    (("pion/sched/vectors/plugin_conformance.json",),
     ("host_unit", "host_e2e")),
    (("station/test/fixtures/thumbs/",),
     ("host_e2e",)),
    (("station/assets/",),
     ("host_unit", "host_upkeep", "host_e2e", "host_portable_x64")),
    (("bin/stillfail", "bin/stillfail.cmd", "bin/stillfail.ps1"),
     ("host_upkeep", "host_e2e")),
    (("bin/admin-cli.ts",),
     ("host_upkeep", "host_unit", "host_portable_x64")),
)


def _is_host_e2e_pr_direct(path: str) -> bool:
    if (
        path in HOST_E2E_ONLY_EXACT
        or path in (
            "station/test/fixtures/refusal-routes.json",
            "scripts/pion-station-e2e-gate.mjs",
            "pion/station-host/tests/ci-tap-suites.mjs",
            "pion/station-host/tests/ci-tap-suites.json",
        )
        or path.startswith("pion/station-host/e2e/")
    ):
        return True
    if path.startswith("pion/station-host/tests/e2e/"):
        return (
            path not in HOST_TOKEN_TESTS_EXACT
            and path not in HOST_ENGINES_TESTS_EXACT
            and path not in HOST_ROWS_PARITY_TESTS_EXACT
            and path not in HOST_UNIT_TESTS_EXACT
            and path not in CORE_E2E_EXACT
        )
    return False


def _is_launcher_runtime(path: str) -> bool:
    return path.startswith("pion/launcher/") and not path.startswith("pion/launcher/tests/blackbox/")


def _is_host_portable_pr_direct(path: str) -> bool:
    return (
        path in REAL_E2E_EXACT
        or path in SIDE_CORE_EXACT
        or path == "scripts/acquire-pipeline-natives.sh"
        or path == "scripts/ci_mq_native_artifact.py"
        or path == "pion/station-host/scripts/build.sh"
        or _is_launcher_runtime(path)
        or path.startswith((
            "client/shell/",
            "libs/mesh-transport/",
        ))
    )


def _is_host_rows_parity_pr_direct(path: str) -> bool:
    return (
        path in HOST_ROWS_PARITY_TESTS_EXACT
        or path == LAST_NODE_RELEASE
        # (rows-parity-stations.ts reads the notes on how agents work from it)
        or path == "pion/station-main/packages/station_drivers/src/migrations.pion"
        or path.startswith("pion/station-main/packages/station_store/")
        or (path.startswith("pion/station-host/tests/e2e/") and "rows-parity" in path.rsplit("/", 1)[-1])
    )


def _is_host_token_pr_direct(path: str) -> bool:
    return (
        path in HOST_TOKEN_TESTS_EXACT
        or path in CORE_E2E_EXACT
        or path in SIDE_CORE_EXACT
        or _is_launcher_runtime(path)
        # (what each role is answered on each member route: member-route-matrix-parity.test.ts)
        or path in ("pion/station-host/host_sessions/src/member_reads.pion",
                    "pion/station-host/host_sessions/src/member_marks.pion",
                    "pion/station-host/host_sessions/src/members.pion")
        or path.startswith("station/test/support/vault/")
        or path in (
            "cloud/test/dev.ts",
            "cloud/test/harness.ts",
            "cloud/test/bundles.ts",
            "pion/station-host/host_vault/src/vault_reset.pion",
            "pion/station-main/packages/station_cloud/src/vault_lock.pion",
            "pion/station-main/packages/station_vault/src/store.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset_run.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset.pion",
            "pion/client-core/packages/sync/src/cc_vault_reset_view.pion",
            "pion/client-core/packages/sync/src/cc_vault_recovery.pion",
        )
    )


# The last release on Node, which the engines and rows_parity suites hand over from.
LAST_NODE_RELEASE = "scripts/last-node-release.sh"

HOST_ENGINES_DIRECT_PREFIXES = (
    "pion/station-host/host_sessions/src/move",
    "pion/station-host/host_sessions/src/handover",
    "pion/station-host/host_sessions/src/member_move",
    "pion/station-host/host_sessions/src/hub_connect_handover",
    "pion/station-host/host_sessions/src/hub_connect_move",
    "pion/station-host/host_sessions/src/stall_reopen",
    "pion/station-host/host_upkeep/src/handover",
    "pion/station-host/host_upkeep/src/move",
    "pion/station-host/host_upkeep/src/copies_handover",
    "pion/station-host/host_upkeep/src/connects_move",
    "pion/station-host/host_upkeep/src/share_move",
    "pion/station-host/host_upkeep/move_page/",
    "pion/station-host/host_upkeep/move_wire/",
    "pion/station-host/host_main/src/admin_handover",
    "pion/station-host/host_connects/src/chrome_handover",
    "pion/station-host/host_passwords/src/handover",
    "pion/station-host/host_vault/src/handover",
    "pion/station-host/host_vault/src/move_vault",
    "pion/station-main/packages/station_sessions_host/src/handover",
    "pion/station-main/packages/station_store/src/handover",
    "pion/station-main/packages/station_replica/src/move_",
)


def _is_host_engines_pr_direct(path: str) -> bool:
    return (
        path in HOST_ENGINES_TESTS_EXACT
        or path in ("station/test/child-processes.ts", LAST_NODE_RELEASE)
        or _is_launcher_runtime(path)
        or path.startswith(HOST_ENGINES_DIRECT_PREFIXES)
    )


# The tmpfs TMPDIR the host's unit tests run in (station-host, station-host-sessions, station-host-upkeep).
CI_NODE_TMP = "pion/client-core/test/ci-node-tmp.sh"


def _is_host_upkeep_pr_direct(path: str) -> bool:
    return (
        path.startswith((
            "pion/station-host/host_upkeep/",
            "pion/station-host/host_connects/",
            "pion/station-host/host_mesh/",
            "pion/station-host/host_devices/",
            "pion/station-host/host_vault/",
            "pion/station-host/host_plugins/",
            "pion/station-host/host_runtime/",
            "pion/station-host/tests/hub_rig/",
            "pion/station-host/tests/runtime/",
            "pion/station-host/tests/streams/",
            "pion/plugin_registry/",
            "pion/plugin_sdk/",
            "pion/sched/",
            "pion/base/packages/wire/",
        ))
        or path in ("pion/station-host/pion.toml", "pion/station-host/pion.lock", CI_NODE_TMP)
    )


UPKEEP_CONTRACTS = (
    "pion/station-host/host_upkeep/tests/",
    "pion/station-host/host_connects/tests/",
    "pion/station-host/host_devices/tests/",
    "pion/station-host/host_mesh/integration/",
    "pion/station-host/host_vault/tests/",
    "pion/station-host/host_plugins/tests/",
    "pion/station-host/tests/runtime/",
    "pion/station-host/tests/streams/",
    "pion/station-host/tests/hub_rig/",
)

LAUNCHER_INPUT = re.compile(r"^(station/test/w10-0-station-pion-guards\.test\.ts|scripts/(check\.sh|mesh-base\.ts|native\.ts|i18n-words\.ts)|pion/app/scripts/check-hygiene\.sh|pion/launcher/[\s\S]+|pion/station-host/host_main/src/main\.pion|station/test/support/mesh/.+|pion/station-main/packages/mesh_(wire|door|accept)/.+|\.github/workflows/pion-station-main\.yml|\.node-version)$")


def plan_paths(
    paths: list[str],
    force_all: bool = False,
    pr: bool = False,
    queue_only: bool = False,
) -> dict[str, bool]:
    if force_all and (pr or queue_only):
        raise ValueError("force_all cannot be combined with pr or queue_only")
    if pr and queue_only:
        raise ValueError("pr and queue_only are mutually exclusive")
    if force_all:
        return {k: True for k in ALL_BOOL_KEYS}

    out = {k: False for k in ALL_BOOL_KEYS}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue

        if p in C_SHIM_EXACT or p.startswith(C_SHIM_PREFIXES):
            out["c_shims"] = True

        if _is_workflow_wide(p):
            for k in ALL_WORK_KEYS:
                out[k] = True
            continue

        if is_doc_only(p):
            continue

        if p in SIDE_CORE_EXACT:
            out["host_portable_x64"] = True
            out["host_token"] = True
            continue

        if p in CORE_E2E_EXACT:
            out["host_token"] = True
            continue

        if p.startswith(CORE_E2E_PREFIXES) and not p.startswith(SHARED_STATION_PREFIXES):
            if not is_test_source(p) and not p.startswith(CORE_E2E_NON_RUNTIME_PACKAGES):
                out["host_token"] = True
                if p.startswith(HOST_ONLY_SHARED_PREFIXES):
                    for k in HOST_RUNTIME_KEYS:
                        out[k] = True
            continue

        if p == "shared/lock.ts":
            out["main_unit"] = True
            continue

        if p == "station/test/fixtures/refusal-routes.json":
            out["host_e2e"] = True
            continue

        if p.startswith("pion/station-main/scripts/test_ci_plan_pion_station_main.py"):
            out["main_unit"] = True
            continue

        if p == "scripts/ci_mq_native_artifact.py":
            out["main_unit"] = True
            out["host_portable_x64"] = True
            out["host_portable_arm64"] = True
            continue

        if p == "scripts/test_ci_mq_native_artifact.py":
            out["main_unit"] = True
            continue

        if p.startswith("pion/station-main/"):
            out["main_unit"] = True
            if not is_test_source(p):
                out["test_harness"] = True
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(SHARED_STATION_PREFIXES) or p in STATION_I18N_EXACT or p in SHARED_STATION_MANIFESTS:
            out["main_unit"] = True
            if not is_test_source(p):
                out["test_harness"] = True
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(HOST_ONLY_SHARED_PREFIXES):
            if not is_test_source(p):
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(CODECGEN_RT_PREFIX) or p == CODECGEN_WORKSPACE_MANIFEST:
            # The helpers every generated codec of the host calls: linked into the host like its own sources.
            out["main_unit"] = True
            out["host_unit"] = True
            if not is_test_source(p):
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith("pion/tools/codecgen/"):
            out["main_unit"] = True
            out["host_unit"] = True
            continue

        if p.startswith("pion/station-test-harness/"):
            out["test_harness"] = True
            continue

        if p.startswith(SHELL_NATIVE_PREFIXES) or p in SHELL_NATIVE_EXACT:
            out["test_harness"] = True
            for k in HOST_RUNTIME_KEYS:
                out[k] = True
            continue

        if p.startswith("pion/runner/"):
            if not p.startswith("pion/runner/tests/blackbox/"):
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith("pion/cli/"):
            # stillfail-cli: the jobs' stillfail-job in the host's own tests (STILLFAIL_CLI); pion/cli's tests are
            # scripts/check.sh's.
            if not is_test_source(p):
                out["host_unit"] = True
                out["host_upkeep"] = True
            continue

        if p == CI_NODE_TMP:
            out["host_unit"] = True
            out["host_upkeep"] = True
            continue

        if p == "station/test/child-processes.ts":
            # Shared helper imported by lifecycle.mjs, runner_cleanup.mjs (peers/rig_tunnel), and cross-engine-harness.ts.
            out["host_unit"] = True
            out["host_engines"] = True
            continue

        if p == LAST_NODE_RELEASE:
            out["host_engines"] = True
            out["host_rows_parity"] = True
            continue

        if p == "scripts/acquire-pipeline-natives.sh":
            out["host_unit"] = True
            out["host_upkeep"] = True
            out["host_portable_x64"] = True
            out["host_e2e"] = True
            out["host_token"] = True
            out["host_engines"] = True
            out["host_rows_parity"] = True
            continue

        if p.startswith("pion/station-host/"):
            if p.startswith(UPKEEP_CONTRACTS):
                out["host_upkeep"] = True
                if p.endswith(".pion"):
                    out["host_unit"] = True
            elif is_test_source(p) or p in HOST_UNIT_TESTS_EXACT:
                out["host_unit"] = True
                if p.startswith((
                    "pion/station-host/host_mesh/",
                    "pion/station-host/host_upkeep/",
                    "pion/station-host/host_connects/",
                )):
                    out["host_upkeep"] = True
            elif p in HOST_ENGINES_TESTS_EXACT:
                out["host_engines"] = True
            elif p in HOST_ROWS_PARITY_TESTS_EXACT:
                out["host_rows_parity"] = True
            elif p in HOST_TOKEN_TESTS_EXACT:
                out["host_token"] = True
            elif p in HOST_E2E_ONLY_EXACT or (
                p.startswith("pion/station-host/tests/e2e/blackbox-http-") and p.endswith(".test.ts")
            ):
                out["host_e2e"] = True
            elif p.startswith("pion/station-host/tests/e2e/") and p.endswith(".test.ts"):
                # Unlisted e2e *.test.ts: fail open across e2e/token/engines/rows-parity.
                out["host_e2e"] = True
                out["host_token"] = True
                out["host_engines"] = True
                out["host_rows_parity"] = True
            elif p.startswith("pion/station-host/tests/"):
                # Shared fixtures/harnesses under pion/station-host/tests/ (e.g. claude_fixture.mjs, member-door.ts).
                out["host_unit"] = True
                out["host_e2e"] = True
                out["host_token"] = True
                out["host_engines"] = True
                out["host_rows_parity"] = True
            elif p.startswith("pion/station-host/host_main/"):
                # Top-level binary entrypoint: neither station-host-upkeep nor station-host-sessions depends on it.
                for k in HOST_MAIN_RUNTIME_KEYS:
                    out[k] = True
            else:
                # Production host source, manifest, lockfile, native C/H, codecs, build.sh.
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith("pion/launcher/"):
            if _is_launcher_runtime(p):
                out["host_portable_x64"] = True
                out["host_token"] = True
                out["host_engines"] = True
                out["host_rows_parity"] = True
            continue

        matched_exact = False
        if p in REAL_E2E_EXACT:
            out["host_portable_x64"] = True
            matched_exact = True
        if p in HOST_UNIT_TESTS_EXACT:
            out["host_unit"] = True
            matched_exact = True
        if p in HOST_TOKEN_TESTS_EXACT:
            out["host_token"] = True
            matched_exact = True
        if p in HOST_E2E_ONLY_EXACT:
            out["host_e2e"] = True
            matched_exact = True
        if matched_exact:
            continue

        # Note: `cloud/src/` is not in `on.push.paths`;
        # its rule applies when such files change alongside a workflow-triggering path on the same branch.
        if p == "station/test/mb-harness.ts" or p.startswith("station/test/support/"):
            out["host_unit"] = True
            out["host_portable_x64"] = True
            out["host_e2e"] = True
            out["host_token"] = True
            out["host_engines"] = True
            out["host_rows_parity"] = True
            continue

        if p.startswith("cloud/src/"):
            out["host_portable_x64"] = True
            out["host_token"] = True
            continue

    if pr:
        cleaned = [raw.strip() for raw in paths if raw.strip()]
        if not any(_is_workflow_wide(p) for p in cleaned):
            if out["host_upkeep"] and not any(_is_host_upkeep_pr_direct(p) for p in cleaned):
                out["host_upkeep"] = False
            if out["host_e2e"] and not any(_is_host_e2e_pr_direct(p) for p in cleaned):
                out["host_e2e"] = False
            if (out["host_portable_x64"] or out["host_portable_arm64"]) and not any(
                _is_host_portable_pr_direct(p) for p in cleaned
            ):
                out["host_portable_x64"] = False
                out["host_portable_arm64"] = False
            if out["host_rows_parity"] and not any(_is_host_rows_parity_pr_direct(p) for p in cleaned):
                out["host_rows_parity"] = False
            if out["host_token"] and not any(_is_host_token_pr_direct(p) for p in cleaned):
                out["host_token"] = False
            if out["host_engines"] and not any(_is_host_engines_pr_direct(p) for p in cleaned):
                out["host_engines"] = False
            if out["c_shims"]:
                out["c_shims"] = False

    if queue_only:
        pr_out = plan_paths(paths, pr=True)
        return {k: out[k] and not pr_out[k] for k in ALL_BOOL_KEYS}

    return out


# --- A push to main & lazy schedule -----------------------------------------------------------------------------------

WORKFLOW = ".github/workflows/pion-station-main.yml"
MAIN_RUNS_LOOKED_AT = 5
MAX_SKIP_REUSE_DEPTH = 48
MG_RUNS_LOOKED_AT = 16
ANCESTOR_MG_DEPTH = 12
PR_RUNS_LOOKED_AT = 5
MAIN_CACHE_MAX_AGE_S = 4 * 3600
SOFT_CACHE_MAX_AGE_S = 1800
# Incremental reach + mold keeps host_unit refreshes cheap enough to avoid 30m stale windows.
GROUP_SOFT_CACHE_MAX_AGE_S: dict[str, int] = {
    "host_unit": 600,
}
SCHEDULE_CACHE_MAX_AGE_S = 5 * 86400
MAIN_DEADLINE_S = 45.0

HOST_LINUX_BIN_CONSUMERS = (
    "host_e2e",
    "host_engines",
    "host_rows_parity",
    "host_token",
)

MAIN_CACHE_GROUPS = (
    "main_unit",
    "test_harness",
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_linux_bin",
    "host_token",
)

# Match the host and station scopes in .github/actions/pion-cas/action.yml.
MAIN_HARD_CACHE_SEED_INPUTS = {
    k: ("pion/station/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh", "pion/base/pion.toml", "pion/rules/pion.toml") + (
        ("pion/station-host/pion.toml", CODECGEN_WORKSPACE_MANIFEST, "pion/sched/pion.toml")
        if k.startswith("host_") else ("pion/station/pion.toml", "pion/station-main/pion.toml")
    )
    for k in MAIN_CACHE_GROUPS
}
MAIN_SOFT_CACHE_SEED_INPUTS = {
    k: ("pion/station/", "pion/station-main/", "pion/rules/", "pion/base/") + (
        ("pion/station-host/", "pion/sched/packages/sched_core/", CODECGEN_RT_PREFIX) if k.startswith("host_") else ()
    )
    for k in MAIN_CACHE_GROUPS
}
# The token job downloads the host and builds only the client stdio bridge.
MAIN_HARD_CACHE_SEED_INPUTS["host_token"] = (
    "pion/station/TOOLCHAIN", "pion/app/TOOLCHAIN", "pion/station/scripts/ensure-pionc.sh",
    "pion/client-core/pion.toml", "pion/base/pion.toml",
)
MAIN_SOFT_CACHE_SEED_INPUTS["host_token"] = ("pion/client-core/", "pion/base/")
MAIN_SOFT_CACHE_EXCLUDED_PREFIXES = (
    "pion/station-host/tests/e2e/", "pion/station-host/tests/steady/",
    "pion/station-main/scripts/", "pion/station/scripts/", "pion/station/docs/",
    "pion/rules/proofs/", "pion/rules/protocol/", "pion/rules/scripts/", "pion/rules/test/",
)


def _hard_cache_input(k: str, path: str) -> bool:
    if path in MAIN_HARD_CACHE_SEED_INPUTS[k] or path.startswith(".github/actions/pion-cas/"):
        return True
    # Only host_unit and host_upkeep write reach.json for binaries linked against stillfail_shell.
    if (k in ("host_unit", "host_upkeep") and not is_doc_only(path) and not path.endswith(".md")
            and (path.startswith(SHELL_NATIVE_PREFIXES) or path in ("client/Cargo.toml", "client/Cargo.lock"))):
        return True
    if k == "host_token":
        return (path.startswith(MAIN_SOFT_CACHE_SEED_INPUTS[k])
                and not path.startswith(CORE_E2E_NON_RUNTIME_PACKAGES) and path.endswith("/pion.lock"))
    # The station scope hashes the harness lockfiles, but excludes its sources and manifest.
    roots = ("pion/station-host/",) if k.startswith("host_") else (
        "pion/station/", "pion/station-main/", "pion/station-test-harness/",
    )
    return path.endswith("/pion.lock") and path.startswith(roots)


def _soft_cache_input(k: str, path: str) -> bool:
    if (not path.startswith(MAIN_SOFT_CACHE_SEED_INPUTS[k]) or path.startswith(MAIN_SOFT_CACHE_EXCLUDED_PREFIXES)
            or is_test_source(path) or is_doc_only(path) or path.endswith(".md")):
        return False
    if k == "host_token":
        return not path.startswith((*CORE_E2E_NON_RUNTIME_PACKAGES, "pion/client-core/test/"))
    if re.match(r"pion/station-host/(?:[^/]+/)?tests/", path) and path.endswith((".ts", ".mjs", ".json", ".py", ".sh")):
        return False
    if k == "host_upkeep":
        return not path.startswith("pion/station-host/host_main/")
    return not path.startswith(UPKEEP_CONTRACTS)


PLAN_STEP = "Plan pion-station-main jobs"
MAIN_UNIT_STEP = "Pion fmt, check, and unit tests"
C_SHIMS_LINUX_STEP = "Run station_sys C11 tests on Linux (Plain, ASan+UBSan, TSan)"
HARNESS_GATE_STEP = "Restore Pion CAS & git checkouts (station-test-harness)"
HARNESS_RUN_STEP = "Run the launcher's tests and static guards beside station-test-harness --all (linux-x64)"

GROUP_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "c_shims": {
        "pion-main-unit": (C_SHIMS_LINUX_STEP,),
        "c-sys-shims-macos": (),
        "c-sys-shims-windows": (),
    },
    "main_unit": {"pion-main-unit": (MAIN_UNIT_STEP,)},
    "test_harness": {"launcher-guards-and-harness": (HARNESS_GATE_STEP, HARNESS_RUN_STEP)},
    "host_unit": {"station-host": ()},
    "host_upkeep": {"station-host-upkeep": (), "station-host-sessions": ()},
    "host_portable_x64": {"station-host-portable (linux-x64)": ()},
    "host_portable_arm64": {"station-host-portable (linux-arm64)": ()},
    "host_e2e": {
        "station-host-e2e (faults)": (),
        "station-host-e2e (moves)": (),
        "station-host-e2e (blackbox-0)": (),
        "station-host-e2e (blackbox-1)": (),
        "station-host-e2e (blackbox-2)": (),
    },
    "host_token": {"station-host-token": ()},
    "host_engines": {"station-host-engines": ()},
    "host_rows_parity": {"station-host-rows-parity": ()},
    "host_linux_bin": {"station-host-linux-bin": ()},
}


def job_of(run_name: str) -> str:
    return run_name.split(" (", 1)[0]


def _job_problem(found: list[dict], run: str, gated: tuple[str, ...], skipped: tuple[str, ...] = ()) -> str | None:
    if len(found) != 1:
        return f"{run}: {len(found)} jobs of that name"
    a = found[0]
    steps = a.get("steps")
    if a.get("status") != "completed" or a.get("conclusion") != "success":
        return f"{run}: {a.get('conclusion') or a.get('status')}"
    if not isinstance(steps, list) or not steps:
        return f"{run}: no steps listed"
    if any(not isinstance(st, dict) or st.get("conclusion") not in ("success", "skipped") for st in steps):
        return f"{run}: a step did not pass"
    for name in gated + skipped:
        hits = [st for st in steps if st.get("name") == name]
        if len(hits) != 1:
            return f"{run}: step {name!r} not found once"
        if hits[0]["conclusion"] != ("skipped" if name in skipped else "success"):
            return f"{run}: step {name!r} {hits[0]['conclusion']}"
    return None


def group_evidence(api_jobs: list[dict]) -> dict[str, str | None]:
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    out: dict[str, str | None] = {}
    for g in GROUP_RUNS:
        for run, gated in GROUP_RUNS[g].items():
            out[g] = _job_problem(by_name.get(run, []), run, gated)
            if out[g]:
                break
    # Fail closed when station-host delegated the 7 tail suites to station-host-linux-bin and that job did not pass.
    if out["host_unit"] is None and out["host_linux_bin"] is not None:
        lb = by_name.get("station-host-linux-bin", [])
        if lb and not (
            len(lb) == 1
            and lb[0].get("status") == "completed"
            and lb[0].get("conclusion") == "skipped"
            and lb[0].get("steps") == []
        ):
            out["host_unit"] = f"delegated tail suites: {out['host_linux_bin']}"
    return out


def _exact_runs(group: str, jobs: list[dict]) -> bool:
    runs = GROUP_RUNS[group]
    if group in ("host_portable_x64", "host_portable_arm64"):
        # Dynamic matrix: the other target may validly run beside this target.
        allowed = {"station-host-portable (linux-x64)", "station-host-portable (linux-arm64)"}
        return all(j["name"] in allowed for j in jobs if job_of(j["name"]) == "station-host-portable")
    names = {job_of(run) for run in runs}
    return all(j["name"] in runs for j in jobs if job_of(j["name"]) in names)


PORTABLE_SKIP_NAMES = frozenset({
    "station-host-portable",
    "station-host-portable (${{ matrix.target }})",
})
E2E_SKIP_NAMES = frozenset({
    "station-host-e2e",
    "station-host-e2e (${{ matrix.shard }})",
})


def _planned_skip(group: str, jobs: list[dict]) -> bool:
    if group == "main_unit":
        found = [j for j in jobs if j.get("name") == "pion-main-unit"]
        return _job_problem(found, "pion-main-unit", (PLAN_STEP,), (MAIN_UNIT_STEP,)) is None
    if group == "c_shims":
        found = [j for j in jobs if j.get("name") == "pion-main-unit"]
        if _job_problem(found, "pion-main-unit", (PLAN_STEP,), (C_SHIMS_LINUX_STEP,)) is not None:
            return False
        for name in ("c-sys-shims-macos", "c-sys-shims-windows"):
            hits = [j for j in jobs if j.get("name") == name]
            if len(hits) != 1 or hits[0].get("status") != "completed" or hits[0].get("conclusion") != "skipped" or hits[0].get("steps") != []:
                return False
        return True
    if group == "test_harness":
        hits = [j for j in jobs if j.get("name") == "launcher-guards-and-harness"]
        if len(hits) != 1 or hits[0].get("status") != "completed":
            return False
        if hits[0].get("conclusion") == "skipped" and hits[0].get("steps") == []:
            return True
        return _job_problem(hits, "launcher-guards-and-harness", (HARNESS_RUN_STEP,), (HARNESS_GATE_STEP,)) is None
    if group in ("host_portable_x64", "host_portable_arm64"):
        other_run = "station-host-portable (linux-arm64)" if group == "host_portable_x64" else "station-host-portable (linux-x64)"
        portables = [j for j in jobs if job_of(str(j.get("name"))) == "station-host-portable"]
        if len(portables) == 1 and portables[0].get("name") in PORTABLE_SKIP_NAMES:
            return portables[0].get("status") == "completed" and portables[0].get("conclusion") == "skipped" and portables[0].get("steps") == []
        # Dynamic matrix ran only the other target and omitted this one.
        if len(portables) == 1 and portables[0].get("name") == other_run:
            return _job_problem(portables, other_run, ()) is None
        return False
    if group == "host_e2e":
        found = [j for j in jobs if job_of(str(j.get("name"))) == "station-host-e2e"]
        return (len(found) == 1 and found[0].get("name") in E2E_SKIP_NAMES
                and found[0].get("status") == "completed" and found[0].get("conclusion") == "skipped"
                and found[0].get("steps") == [])
    for name in {job_of(r) for r in GROUP_RUNS[group]}:
        found = [j for j in jobs if job_of(str(j.get("name"))) == name]
        if len(found) != 1 or found[0].get("name") != name or found[0].get("status") != "completed":
            return False
        if found[0].get("conclusion") != "skipped" or found[0].get("steps") != []:
            return False
    return True


# Keep the sparse-checkout planners self-contained. Only main uses a persistent connection.
_requests = ContextVar("pion_plan_requests", default=None)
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


def _gh(api: str, path: str, token: str, deadline: float) -> dict:
    requests = _requests.get()
    if requests is not None:
        requests.append("jobs" if "/jobs?" in path else "commits" if "/git/commits/" in path else "runs")
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 1:
            raise TimeoutError("planning deadline")
        req = urllib.request.Request(api + path, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        try:
            return _read_json(req, timeout=min(10.0, max(1.0, left)))
        except urllib.error.HTTPError as e:
            if attempt == 1 or e.code not in (429, 500, 502, 503, 504):
                raise
            rem = deadline - time.monotonic()
            if rem < 2.5:
                raise
            time.sleep(min(1.0, max(0.0, rem - 1.5)))
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt == 1:
                raise
            rem = deadline - time.monotonic()
            if rem < 2.5:
                raise
            time.sleep(min(1.0, max(0.0, rem - 1.5)))
    raise TimeoutError("planning deadline")


def _git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=30).stdout


def _changes(start: str, end: str) -> list[str]:
    raw = _git("diff", "--no-renames", "--name-only", "-z", start, end)
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


def _plan_passed(jobs: list[dict]) -> bool:
    return (_job_problem([j for j in jobs if j.get("name") == "pion-main-unit"], "pion-main-unit", (PLAN_STEP,)) is None
            and all(j.get("run_attempt") == 1 and j.get("status") == "completed"
                    and j.get("conclusion") in ("success", "skipped") for j in jobs))


def _filter_main_push_runs(runs: list[dict], repo: str, run_id: int, run_number: int) -> list[dict]:
    cands = []
    for r in runs:
        if not isinstance(r.get("run_number"), int) or not isinstance(r.get("id"), int):
            raise ValueError(f"a run of no number or id: {r.get('id')!r}")
        if r["id"] == run_id or r["run_number"] >= run_number:
            continue
        missing = [k for k in ("event", "head_branch", "path", "status", "conclusion", "head_sha") if not r.get(k)]
        if not (r.get("head_repository") or {}).get("full_name"):
            missing.append("head_repository")
        if missing:
            raise ValueError(f"run {r['id']} says no {', '.join(missing)}")
        if (r["event"] != "push" or r["head_branch"] != "main" or r["path"].split("@")[0] != WORKFLOW
                or r["head_repository"]["full_name"] != repo):
            continue
        if r["status"] != "completed":
            raise ValueError(f"run {r['id']} is {r['status']!r}")
        cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    return cands


def choose_baseline(runs: list[dict], jobs_of, repo: str, run_id: int,
                    run_number: int) -> tuple[dict | None, list[dict], list[str], list[dict]]:
    passed: list[str] = []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    for r in cands[:MAIN_RUNS_LOOKED_AT]:
        api_jobs = jobs_of(r["id"])
        if r["conclusion"] == "cancelled" and not any(a.get("steps") or a.get("started_at") for a in api_jobs):
            passed.append(f"run {r['id']}: cancelled before any job began")
            continue
        chain: list[dict] = []
        if not passed and cands and cands[0]["id"] == r["id"]:
            prev_num = r["run_number"]
            for idx in range(1, min(len(cands), 1 + MAX_SKIP_REUSE_DEPTH)):
                cand = cands[idx]
                if cand["run_number"] >= prev_num:
                    break
                if idx + 1 < len(cands) and cand["run_number"] == cands[idx + 1]["run_number"]:
                    break
                chain.append(cand)
                prev_num = cand["run_number"]
        return r, api_jobs, passed, chain
    return None, [], passed, []


# Non-station directories ignored on `push: main` only after MAIN_INPUTS and plan_paths() miss:
# real compile/run dependencies under these prefixes (`pion/app/scripts/check-hygiene.sh`, `pion/app/native/`,
# `pion/client-core/test/fixtures/hub-open.json`, `STATION_I18N_EXACT`, and `cloud/test/{dev,harness,bundles}.ts`)
# are matched first via MAIN_INPUTS or plan_paths(), and all remaining subpaths are safely ignored.
# Intentionally excludes `cloud/` and `client/i18n/` as whole roots so `cloud/src/`, `client/i18n/brand.ts`, and
# unknown top-level files are never silently ignored.
MAIN_IGNORED_PREFIXES: tuple[str, ...] = (
    ".agents/",
    ".githooks/",
    ".github/actions/apptools/",
    ".github/actions/disk-mark/",
    ".github/actions/msvc/",
    ".github/actions/natives/",
    ".github/actions/pion-ui/",
    ".github/actions/setup-android-release/",
    ".github/actions/setup-mac/",
    ".github/actions/setup-native-linux/",
    "pion/ui/",
    "pion/app/",
    "pion/updater/",
    "pion/tui/",
    "pion/wasm_vm/",
    "pion/client-core/test/",
    "pion/client-core/scripts/",
    "pion/plugin_sdk/",
    "pion/plugin_registry/",
    "pion/rules/proofs/",
    "pion/rules/protocol/",
    "pion/rules/scripts/",
    "pion/rules/test/",
    "pion/tools/apptools/",
    "pion/sched/packages/sched_cli/",
    "pion/sched/scripts/",
    "pion/station/docs/",
    # (the end-to-end runs of scripts/side.sh: their driver, e2e/pion-core-driver.ts, is mapped above)
    "e2e/",
    "pion/fullstack/",
    "client/i18n/catalog/",
    "client/iroh-wasm/",
    "client/math/",
    "client/fixtures/",
    "cloud/test/",
    "cloud/l4es/",
    "cloud/selfhost/",
    "cloud/dht-node/",
    "cloud/side/",
    "cloud/migrations/",
    "cloud/status/",
    "station/native/helper/",
    "station/native/screen/",
    "station/native/screen-linux/",
    "station/side/",
    "station/docker/",
    "station/l4es/",
    "station/tools/",
    # (only host_sessions unit tests read golden-corpus, which run in pipeline.yml's station-host-sessions)
    "station/test/golden-corpus/",
    "apps/",
    "web/",
    "website/",
    "design/",
    "test/",
)


# Existing root `scripts/*` files not read by any `pion-station-main.yml` job or test;
# ignored on `push: main` only after MAIN_INPUTS and plan_paths() miss (unknown new scripts still fail open).
MAIN_IGNORED_SCRIPT_FILES: frozenset[str] = frozenset({
    "scripts/agents-paths.ts",
    "scripts/app-station.ts",
    "scripts/beta-deadline-test.sh",
    "scripts/brand-words.allow",
    "scripts/build-git-pack-seed.sh",
    "scripts/build-ui-pack-seed.sh",
    "scripts/build-sw.mjs",
    "scripts/changelog-put.sh",
    "scripts/check-hub-inbox.sh",
    "scripts/check-hub-routing.sh",
    "scripts/check-listeners.ts",
    "scripts/ci-needs.py",
    "scripts/ci-time.ts",
    "scripts/crash-symbols.ts",
    "scripts/deployed-marker.py",
    "scripts/orphan-tests.ts",
    "scripts/pion-station-gaps.allow",
    "scripts/pion-station-gaps.ts",
    "scripts/test_deployed_marker.py",
    "scripts/download-artifact-test.sh",
    "scripts/download-artifact.sh",
    "scripts/e2e-local-sparse.test.mjs",
    "scripts/e2e-local.sh",
    "scripts/features-check.ts",
    "scripts/fonts.py",
    "scripts/front-generation.json",
    "scripts/front-generation.ts",
    "scripts/g3-timeout.mjs",
    "scripts/gate-rerun-check.hung.json",
    "scripts/gate-rerun-check.mjs",
    "scripts/gate-rerun-check.natives.json",
    "scripts/gate-rerun-check.pion-cas.json",
    "scripts/gate-rerun-check.test.mjs",
    "scripts/gen-pion-i18n.d.mts",
    "scripts/git-history.test.mjs",
    "scripts/git-sparse-expand.test.mjs",
    "scripts/host-sessions-guards.sh",
    "scripts/host-sessions-made-with.sh",
    "scripts/github-ci-wait-test.sh",
    "scripts/helper-tests.ts",
    "scripts/helper-version.ts",
    "scripts/installers.ts",
    "scripts/l4es-image-put.ts",
    "scripts/l4es-image.sh",
    "scripts/lex.ts",
    "scripts/mac-feeds.sh",
    "scripts/move-cloud.ts",
    "scripts/mq-cancel-stale.py",
    "scripts/mq-mac-station-pion.sh",
    "scripts/native-download-test.mjs",
    "scripts/node-dist.sh",
    "scripts/node-here.sh",
    "scripts/option-digits.py",
    "scripts/pion-app-words.allow",
    "scripts/pion-base-sse.ts",
    "scripts/pion-base-words.json",
    "scripts/pion-base-words.ts",
    "scripts/pion-core-words.allow",
    "scripts/pion-fetch-retry.sh",
    "scripts/pion-fetch-retry.test.mjs",
    "scripts/pion-station-host-words.allow",
    "scripts/pion-station-hygiene.mjs",
    "scripts/pion-station-words.allow",
    "scripts/pion-tui-words.allow",
    "scripts/pion-ui-words.allow",
    "scripts/pipeline-closure.rb",
    "scripts/plan-covers.ts",
    "scripts/plan-inline-guards.sh",
    "scripts/plan-job.sh",
    "scripts/plan.sh",
    "scripts/pq-release-guard.ts",
    "scripts/pq-tls-guard.ts",
    "scripts/privacy-page.ts",
    "scripts/promote-web.py",
    "scripts/reader-skips.ts",
    "scripts/release-deltas.ts",
    "scripts/release-drop.ts",
    "scripts/release-included.test.ts",
    "scripts/release-prune.ts",
    "scripts/release-put.sh",
    "scripts/release-told.sh",
    "scripts/release.sh",
    "scripts/scale-gate.ts",
    "scripts/secret-scan-plan.py",
    "scripts/set-slack-tokens.py",
    "scripts/shapes.ts",
    "scripts/share-looks.ts",
    "scripts/shared-words.allow",
    "scripts/side.sh",
    "scripts/sqlite-table-lock.py",
    "scripts/stable-published.ts",
    "scripts/station-deltas.sh",
    "scripts/station-host-macos-cleanup.sh",
    "scripts/station-shared-table-guard.ts",
    "scripts/station-slice.sh",
    "scripts/station-support-apart.ts",
    "scripts/station-windows-posix-guard.ts",
    "scripts/test-mq-cancel-stale.py",
    "scripts/test-sleeps.allow.json",
    "scripts/test-sleeps.ts",
    "scripts/test_undone.py",
    "scripts/testflight-distribute-test.sh",
    "scripts/testflight-distribute.sh",
    "scripts/testflight-products-test.sh",
    "scripts/testflight-products.sh",
    "scripts/testflight-tests-test.sh",
    "scripts/testflight-tests.sh",
    "scripts/timers.ts",
    "scripts/tokens.ts",
    "scripts/tui-release.ts",
    "scripts/undone.py",
    "scripts/undone.sh",
    "scripts/undone_test.sh",
    "scripts/wait-natives.sh",
    "scripts/web-deltas.ts",
    "scripts/web-words.allow",
    "scripts/win-feeds.sh",
    "scripts/windows-checks.ts",
    "scripts/with-timeout-test.sh",
    "scripts/workflow-guards.test.mjs",
})

# Client-only `shared/*.ts` files with zero references in station/pion-station (guarded by anti-drift test).
MAIN_IGNORED_SHARED_FILES: frozenset[str] = frozenset({
    "shared/bareLinks.ts",
    "shared/drive-browse.ts",
    "shared/ops.ts",
    "shared/picture-relay.ts",
    "shared/plain.ts",
    "shared/sse.ts",
    "shared/topics.ts",
})

# Client-only `client/*.ts` helpers with zero references in station/pion-station (guarded by anti-drift test).
MAIN_IGNORED_CLIENT_FILES: frozenset[str] = frozenset({
    "client/base64.ts",
    "client/calendar.ts",
    "client/collate.ts",
    "client/device-topics.ts",
    "client/format.ts",
    "client/host-sql.ts",
    "client/json.ts",
    "client/limits.ts",
    "client/whitespace.ts",
})

# Existing top-level `.github/*` files not referenced by `pion-station-main.yml` (guarded by anti-drift test).
MAIN_IGNORED_GITHUB_FILES: frozenset[str] = frozenset({
    ".github/action-archives.sh",
    ".github/actionlint.yaml",
    ".github/dependabot.yml",
    ".github/deploy.sh",
    ".github/ensure-win-unzip.sh",
    ".github/mac_signing.py",
    ".github/rcodesign.sh",
    ".github/release-desktop-both.sh",
    ".github/release-desktop.sh",
    ".github/release.sh",
    ".github/sign-station.sh",
    ".github/sign_rcodesign.py",
    ".github/stable-plan.py",
    ".github/station_sign_parity.py",
    ".github/test_ensure_win_unzip.sh",
    ".github/test_mac_signing.py",
    ".github/test_setup_mac_disk_floor.sh",
    ".github/test_setup_mac_upkeep.sh",
    ".github/test_stable_plan.py",
    ".github/test_win_warm.py",
    ".github/win-warm.py",
})

# Other unrelated existing files ignored on `push: main` only after MAIN_INPUTS and plan_paths() miss
# (enumerated explicitly so unknown new files continue to fail open).
MAIN_IGNORED_EXACT: frozenset[str] = frozenset({
    ".gitattributes",
    ".gitignore",
    "CONTRIBUTING.md",
    "LICENSE",
    "README.zh-CN.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
    "tsconfig.json",
    "client/i18n/notice-codes.json",
    "cloud/.gitignore",
    "cloud/Dockerfile",
    "cloud/build-static.ts",
    "cloud/deploy.py",
    "cloud/deploy_test.py",
    "cloud/dht-node-update.sh",
    "cloud/pack-web.ts",
    "cloud/relay-enroll.sh",
    "cloud/relay-entrypoint.sh",
    "cloud/relay-load.sh",
    "cloud/relay-update.sh",
    "cloud/tsconfig.json",
    "cloud/wrangler.admin.jsonc",
    "cloud/wrangler.jsonc",
    "cloud/wrangler.preview.jsonc",
    "cloud/wrangler.relay.jsonc",
    "cloud/wrangler.site-beta.jsonc",
    "cloud/wrangler.site.jsonc",
    "cloud/wrangler.status.jsonc",
    "cloud/wrangler.web-beta.jsonc",
    "cloud/wrangler.web.jsonc",
    "pion/rules/build.sh",
    "pion/sched/vectors/conformance.json",
    "pion/sched/vectors/projection.json",
    "pion/station/scripts/build.sh",
    "pion/station/scripts/ci_plan_pion_station.py",
    "pion/station/scripts/smoke-stdio.mjs",
    "pion/station/scripts/smoke-stdio-test.mjs",
    "pion/station/scripts/test_ci_plan_pion_station.py",
    "shared/fixtures/fresh-cases.json",
    "station/.gitignore",
    "station/pnpm-workspace.yaml",
    "station/tsconfig.json",
    # (only host_sessions unit tests read these fixtures, which run in pipeline.yml's station-host-sessions)
    "station/test/fixtures/agy-kept.json",
    "station/test/fixtures/claude-left-by-pion.json",
    "station/test/fixtures/notice-reader-page.json",
}) | MAIN_IGNORED_SHARED_FILES | MAIN_IGNORED_CLIENT_FILES | MAIN_IGNORED_GITHUB_FILES


def _is_known_main_noop(path: str) -> bool:
    """Test sources under pion/cli/, CORE_E2E_PREFIXES (excluding SHARED_STATION_PREFIXES), or
    HOST_ONLY_SHARED_PREFIXES, non-runtime leaf packages under CORE_E2E_NON_RUNTIME_PACKAGES,
    other workflow YAMLs (checked unconditionally by ci-timeouts.py in pion-main-unit),
    and unreferenced station/test/*.test.{ts,mjs,js} unit tests are intentionally mapped to zero
    jobs by plan_paths() and must not fail open on push: main."""
    if path.startswith(".github/workflows/") and path.endswith(".yml") and "/" not in path[len(".github/workflows/"):]:
        return True
    if path.startswith("station/test/") and path.endswith((".test.ts", ".test.mjs", ".test.js")):
        return True
    if path.startswith("pion/cli/") and is_test_source(path):
        return True
    if path.startswith(CORE_E2E_NON_RUNTIME_PACKAGES):
        return True
    if not is_test_source(path) or path.startswith(SHARED_STATION_PREFIXES):
        return False
    return path.startswith(CORE_E2E_PREFIXES) or path.startswith(HOST_ONLY_SHARED_PREFIXES)


def _input_changes(paths: list[str]) -> dict[str, str]:
    why: dict[str, str] = {}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue
        if is_doc_only(p) or p.startswith("docs/"):
            continue
        if _is_workflow_wide(p):
            for k in ALL_WORK_KEYS:
                why.setdefault(k, f"changed {ascii(p)}")
            if p in C_SHIM_EXACT:
                why.setdefault("c_shims", f"changed {ascii(p)}")
            continue
        matched = False
        for inputs, groups in MAIN_INPUTS:
            if any(p.startswith(i) if i.endswith("/") else p == i for i in inputs):
                matched = True
                for k in groups:
                    why.setdefault(k, f"changed {ascii(p)}")
        mapped = plan_paths([p])
        for k, v in mapped.items():
            if v:
                matched = True
                why.setdefault(k, f"changed {ascii(p)}")
        if not matched and p.startswith("shared/") and "/" not in p[len("shared/"):] and p.endswith(".ts") and p not in MAIN_IGNORED_SHARED_FILES:
            matched = True
            for k in NODE_HOST_KEYS:
                why.setdefault(k, f"changed {ascii(p)}")
        if not matched:
            if (
                _is_known_main_noop(p)
                or p in MAIN_IGNORED_EXACT
                or p in MAIN_IGNORED_SCRIPT_FILES
                or p.startswith(MAIN_IGNORED_PREFIXES)
            ):
                continue
            # Fail open on main for any non-doc path not explicitly mapped by branch rules or MAIN_INPUTS.
            for k in ALL_WORK_KEYS:
                why.setdefault(k, f"unmapped path {ascii(p)} (fail-open)")
    return why


def _apply_evidence(changed: dict[str, str], evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    why = changed.copy()
    out = {k: k in why for k in ALL_BOOL_KEYS}
    for k in ALL_BOOL_KEYS:
        if not out[k]:
            if evidence.get(k, "no evidence"):
                out[k], why[k] = True, f"not shown passing in the baseline: {evidence.get(k, 'no evidence')}"
            else:
                why[k] = "passed in the baseline, nothing it reads changed"
    return out, why


JOB_BATCH_SIZE = 6


class _JobReads:
    """Only the planner consumes evidence. Workers fetch at most one window ahead."""

    def __init__(self, pool, fetch, deadline):
        self.pool = pool
        self.fetch = fetch
        self.deadline = deadline
        self.ready = {}
        self.pending = {}
        self.waves = 0
        self.begin()

    def begin(self, deadline=None):
        if deadline is not None:
            self.deadline = deadline
        # Unused reads must not make a later scan inherit a speculative failure.
        for rid, future in self.pending.items():
            if not future.cancel() and future.exception() is None:
                self.ready[rid] = future.result()
        self.pending.clear()
        self.probed = False
        self.hints = ()

    def __call__(self, rid):
        if rid in self.ready:
            return self.ready[rid]
        if rid not in self.pending:
            # Do not open another window for an unpredicted read in this one.
            if not self.probed or self.pending or not self.hints:
                self.probed = True
                self.ready[rid] = self.fetch(rid)
                return self.ready[rid]
            self.waves += 1
            self.pending[rid] = self.pool.submit(self.fetch, rid)
            # Hints are local only. Leave any error to the ordered scan at its
            # original position, even if it never reaches that candidate.
            try:
                for other in self.hints:
                    if time.monotonic() >= self.deadline:
                        break
                    if other not in self.ready and other not in self.pending:
                        self.pending[other] = self.pool.submit(self.fetch, other)
                        if len(self.pending) == JOB_BATCH_SIZE:
                            break
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                pass
        self.ready[rid] = self.pending.pop(rid).result()
        return self.ready[rid]


def _local_match(runs, tree):
    # A missing tree in the listing might win before the next exact match.
    # Never ask GitHub for a commit speculatively.
    for r in runs:
        listed = _listed_tree(r)
        if listed is None:
            return
        if listed == tree:
            if _local_tree(r["head_sha"]) == tree:
                yield r["id"]
            return


def _reuse_skips(prior_chain, base: dict, jobs: list[dict], jobs_of, head: str,
                 changed: set[str], deadline: float, eligible: list[tuple[str, set[str]]], pr_passed_for_tree=None, verified=()) -> dict[str, int]:
    if base["conclusion"] != "success" or base.get("run_attempt") != 1:
        return {}
    if not _plan_passed(jobs):
        return {}
    pending = {k for k in ALL_BOOL_KEYS if k not in changed and _planned_skip(k, jobs)}
    if not pending or time.monotonic() >= deadline:
        return {}
    reused: dict[str, int] = {}
    if pr_passed_for_tree is not None:
        base_tree = _git("rev-parse", f"{base['head_sha']}^{{tree}}").decode().strip()
        for k, pr_rid in pr_passed_for_tree(base_tree, pending).items():
            reused[k] = pr_rid
        pending -= set(reused)
    # Record only trees reached through clean, unchanged planned skips. A changed
    # segment ends eligibility before its older endpoint, even after a revert.
    if not pending:
        return reused
    eligible.append((base["head_sha"], pending.copy()))

    jobs_of.begin()

    @cache
    def segment(start, end):
        try:
            _git("merge-base", "--is-ancestor", start, end)
        except subprocess.CalledProcessError as exc:
            if exc.returncode != 1:
                raise
            # A later commit can have a lower run number. Skip it only on linear main.
            _git("merge-base", "--is-ancestor", end, start)
            _git("merge-base", "--is-ancestor", start, head)
            return None
        return _input_changes(_changes(start, end))

    def segments(page, cur):
        for i, prev in enumerate(page):
            if time.monotonic() >= deadline or prev["conclusion"] != "success" or prev.get("run_attempt") != 1:
                return
            start, end = str(prev.get("head_sha") or ""), str(cur.get("head_sha") or "")
            if prev["id"] == cur["id"] or not re.fullmatch(r"[0-9a-f]{40}", start) or start in (end, head):
                return
            changed_here = segment(start, end)
            yield i, prev, start, end, changed_here
            if changed_here is not None:
                cur = prev

    def upcoming(page, index, current, groups):
        if verified:
            yield from _local_match(verified, _local_tree(current["head_sha"]))
        for _, prev, start, _, changed_here in segments(page[index + 1:], current):
            if changed_here is None:
                continue
            groups = groups.difference(changed_here)
            if not groups:
                break
            yield prev["id"]
            if verified:
                yield from _local_match(verified, _local_tree(start))

    cur = base
    for page in prior_chain:
        last = -1
        for index, prev, start, end, seg_changed in segments(page, cur):
            last = index
            if seg_changed is None:
                continue
            # A push path filter can hide the queue commit that changed the input.
            # Check intermediate trees back to (but never across) that change.
            affected = pending.intersection(seg_changed)
            if affected:
                tail = end
                between = _git("rev-list", "--first-parent", "-n", str(ANCESTOR_MG_DEPTH),
                               f"{start}..{end}").decode().splitlines()
                for sha in between[1:]:
                    if time.monotonic() >= deadline:
                        break
                    affected.difference_update(_input_changes(_changes(sha, tail)))
                    if not affected:
                        break
                    eligible.append((sha, affected.copy()))
                    tail = sha
            pending -= set(seg_changed)
            if not pending or time.monotonic() >= deadline:
                return reused
            jobs_of.hints = upcoming(page, index, prev, pending)
            earlier = jobs_of(prev["id"])
            if time.monotonic() >= deadline or not _plan_passed(earlier):
                return reused
            ev = group_evidence(earlier)
            still_pending: set[str] = set()
            for k in pending:
                if ev.get(k) is None and _exact_runs(k, earlier):
                    reused[k] = prev["id"]
                elif _planned_skip(k, earlier):
                    still_pending.add(k)
            if still_pending and pr_passed_for_tree is not None and time.monotonic() < deadline:
                prev_tree = _git("rev-parse", f"{start}^{{tree}}").decode().strip()
                for k, pr_rid in pr_passed_for_tree(prev_tree, still_pending).items():
                    reused[k] = pr_rid
                still_pending -= set(reused)
            pending = still_pending
            eligible.append((start, pending.copy()))
            cur = prev
            if not pending:
                return reused
        if last != len(page) - 1:
            break
    return reused


def _verified_path(repo, event, size):
    return (f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?event={event}"
            f"&status=completed&per_page={size}")


def _list_verified_runs(api: str, repo: str, token: str, deadline: float, log, *, older=False, initial=None) -> list[dict]:
    """List recent completed attempt-1 same-repo merge_group (preferred) and pull_request runs."""
    out: list[dict] = []
    events = (("merge_group", 40),) if older else (("merge_group", MG_RUNS_LOOKED_AT), ("pull_request", PR_RUNS_LOOKED_AT))
    for ev_name, limit in events:
        if time.monotonic() >= deadline:
            break
        try:
            listing = (initial[ev_name].result() if initial else
                       _gh(api, _verified_path(repo, ev_name, 50 if older else 25), token, deadline))
        except Exception as e:
            log(f"{ev_name} lookup skipped ({type(e).__name__}: {e})")
            continue
        cands = []
        for r in listing.get("workflow_runs") or []:
            if (r.get("event") == ev_name and r.get("status") == "completed"
                    and r.get("conclusion") == "success"
                    and r.get("run_attempt") == 1
                    and str(r.get("path") or "").split("@")[0] == WORKFLOW
                    and (r.get("head_repository") or {}).get("full_name") == repo
                    and re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or ""))
                    and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
                cands.append(r)
        cands.sort(key=lambda r: r["run_number"], reverse=True)
        out.extend(cands[:limit])
    return out


def _listed_tree(run: dict) -> str | None:
    # Use the run listing only to rule out unrelated trees. Every possible match
    # still needs the commit lookup and the same job evidence as before.
    commit = run.get("head_commit")
    if not isinstance(commit, dict) or commit.get("id") != run["head_sha"]:
        return None
    tree = commit.get("tree_id")
    return tree if isinstance(tree, str) and re.fullmatch(r"[0-9a-f]{40}", tree) else None


def _local_tree(sha):
    return _git("--no-lazy-fetch", "rev-parse", "--verify", f"{sha}^{{tree}}").decode().strip()


def _commit_tree(api, repo, token, deadline, sha):
    # Successful queue commits are often already in main's history.
    try:
        return _local_tree(sha)
    except subprocess.CalledProcessError:
        obj = _gh(api, f"/repos/{repo}/git/commits/{sha}", token, deadline)
        return (obj.get("tree") or {}).get("sha")


def _make_verified_matcher(api: str, repo: str, token: str, verified_cands: list[dict], jobs_of, deadline: float, log):
    tree_cache: dict[str, str | None] = {}
    jobs_cache: dict[int, tuple[list[dict], dict[str, str | None]] | None] = {}

    def find_for_tree(target_tree: str) -> tuple[dict | None, list[dict], dict[str, str | None]]:
        for r in verified_cands:
            if time.monotonic() >= deadline:
                break
            if _listed_tree(r) not in (None, target_tree):
                continue
            sha = r["head_sha"]
            ev_name = r.get("event") or "verified"
            if sha not in tree_cache:
                try:
                    tree_cache[sha] = _commit_tree(api, repo, token, deadline, sha)
                except Exception as e:
                    log(f"{ev_name} commit {sha[:12]} lookup skipped ({type(e).__name__}: {e})")
                    tree_cache[sha] = None
            if tree_cache[sha] != target_tree:
                continue
            rid = r["id"]
            if rid not in jobs_cache:
                try:
                    v_jobs = jobs_of(rid)
                    jobs_cache[rid] = (v_jobs, group_evidence(v_jobs))
                except Exception as e:
                    log(f"{ev_name} run {rid} jobs lookup skipped ({type(e).__name__}: {e})")
                    jobs_cache[rid] = None
            cached = jobs_cache[rid]
            if cached is not None:
                return r, cached[0], cached[1]
        return None, [], {}

    def passed_for_tree(target_tree: str, groups: set[str]) -> dict[str, int]:
        v_run, v_jobs, v_ev = find_for_tree(target_tree)
        if v_run is None:
            return {}
        return {g: v_run["id"] for g in groups if v_ev.get(g) is None and _exact_runs(g, v_jobs)}

    return find_for_tree, passed_for_tree


def _first_parent_ancestors(limit: int) -> list[tuple[str, str]]:
    """Return up to `limit` first-parent ancestors `(commit_sha, tree_sha)` behind HEAD (excluding HEAD)."""
    try:
        raw = _git("rev-list", "--first-parent", "--format=%H %T", "-n", str(limit + 1), "HEAD").decode(
            "utf-8", errors="replace",
        )
    except (OSError, subprocess.SubprocessError):
        return []
    out: list[tuple[str, str]] = []
    for line in raw.splitlines():
        if line.startswith("commit "):
            continue
        parts = line.split()
        if len(parts) == 2 and re.fullmatch(r"[0-9a-f]{40}", parts[0]) and re.fullmatch(r"[0-9a-f]{40}", parts[1]):
            out.append((parts[0], parts[1]))
    return out[1:limit + 1]


def _fresh_main_cache_groups(
    raw_runs: list[dict], repo: str, run_id: int, run_number: int,
    jobs_of, groups: set[str], now_epoch: float, deadline: float, log,
    paths_by_sha: dict[str, list[str]],
) -> set[str]:
    """Check inputs since each group last ran and passed on main within 4h."""
    remaining = set(groups)
    fresh: set[str] = set()
    if not remaining:
        return fresh
    try:
        cands = _filter_main_push_runs(raw_runs, repo, run_id, run_number)
    except Exception as e:
        log(f"main CAS freshness check skipped ({type(e).__name__}: {e})")
        return fresh
    def writers():
        for r in cands:
            attempt = r.get("run_attempt")
            if type(attempt) is not int or attempt < 1:
                break
            # A late rerun must not renew either freshness window.
            age = _run_age_seconds(r if attempt == 1 else {"created_at": r.get("created_at")}, now_epoch)
            if age is None or age > MAIN_CACHE_MAX_AGE_S:
                break
            yield r, age

    jobs_of.begin(deadline)
    candidates = list(writers())
    for i, (r, age) in enumerate(candidates):
        if not remaining or time.monotonic() >= deadline:
            break
        jobs_of.hints = (x["id"] for x, _ in candidates[i + 1:])
        try:
            r_jobs = jobs_of(r["id"])
        except Exception as e:
            log(f"main CAS freshness run {r['id']} jobs unavailable ({type(e).__name__}: {e})")
            break
        ev = group_evidence(r_jobs)
        passed = {k for k in remaining if ev.get(k) is None and _exact_runs(k, r_jobs)}
        plan = [j for j in r_jobs if j.get("name") == "pion-main-unit"]
        plan_clean = _job_problem(plan, "pion-main-unit", (PLAN_STEP,)) is None
        # Only an intentional skip lets us look behind this run for a writer.
        remaining = {k for k in remaining if k in passed or (plan_clean and _planned_skip(k, r_jobs))}
        if not passed:
            continue
        # Runs are newest first. An older pass cannot override this cache writer.
        remaining -= passed
        rid = r["id"]
        sha = str(r["head_sha"]).lower()
        try:
            if not re.fullmatch(r"[0-9a-f]{40}", sha):
                raise ValueError(f"invalid head_sha {sha!r}")
            if sha not in paths_by_sha:
                _git("merge-base", "--is-ancestor", sha, "HEAD")
                paths_by_sha[sha] = _changes(sha, "HEAD")
            paths = paths_by_sha[sha]
        except Exception as e:
            log(f"{sorted(passed)}: refreshing main CAS cache (cannot verify ancestry or diff "
                f"for main run {rid} at {sha!r}: {type(e).__name__}: {e})")
            continue
        for k in sorted(passed):
            hard = next((p for p in paths if _hard_cache_input(k, p)), None)
            if hard:
                log(f"{k}: refreshing main CAS cache (hard cache input {hard!r} changed since main run {rid})")
                continue
            soft = next((p for p in paths if _soft_cache_input(k, p)), None)
            if soft:
                max_age = GROUP_SOFT_CACHE_MAX_AGE_S.get(k, SOFT_CACHE_MAX_AGE_S)
                reason = f"shared source {soft!r} changed since main run {rid} {int(age)}s ago"
                if age > max_age:
                    log(f"{k}: refreshing main CAS cache ({reason} > {max_age}s)")
                    continue
                log(f"{k}: throttling main CAS refresh ({reason} <= {max_age}s)")
            fresh.add(k)
    return fresh


@_github_session()
def main_push(log, now_epoch: float | None = None) -> dict[str, bool]:
    started = time.monotonic()
    connections = []
    requests = []
    reset = _requests.set(requests)

    def connect():
        _requests.set(requests)
        if not urllib.request.getproxies().get("https"):
            conn = http.client.HTTPSConnection("api.github.com")
            connections.append(conn)
            _connection.set(conn)

    try:
        with ThreadPoolExecutor(max_workers=JOB_BATCH_SIZE, initializer=connect) as pool:
            return _main_plan(log, now_epoch, started, pool)
    finally:
        _requests.reset(reset)
        for conn in connections:
            conn.close()
        log(f"plan elapsed={time.monotonic() - started:.3f}s logical GETs: "
            f"runs={requests.count('runs')} jobs={requests.count('jobs')} commits={requests.count('commits')}")


def _main_plan(log, now_epoch, started, pool):
    deadline = started + MAIN_DEADLINE_S
    last = started

    def mark(stage):
        nonlocal last
        now = time.monotonic()
        log(f"plan {stage}={now - last:.3f}s cumulative job batches={jobs_of.waves}")
        last = now

    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    all_true = {**{k: True for k in ALL_BOOL_KEYS}, "host_linux_bin_cache": False}
    if env.get("GITHUB_RUN_ATTEMPT") != "1":
        log(f"attempt {env.get('GITHUB_RUN_ATTEMPT')!r} of this run: all")
        return all_true
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    head_tree = _git("rev-parse", "HEAD^{tree}").decode().strip()
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id, run_number = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_NUMBER"])

    paths_by_sha: dict[str, list[str]] = {head: []}

    def fetch_jobs(rid):
        got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            raise ValueError(f"run {rid}: its jobs are not listed whole")
        return jobs

    jobs_of = _JobReads(pool, fetch_jobs, deadline)
    push_path = (f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?branch=main&event=push"
                 "&exclude_pull_requests=true&per_page=25")
    initial = {ev: pool.submit(_gh, api, _verified_path(repo, ev, 25), token, deadline)
               for ev in ("merge_group", "pull_request")}
    push = pool.submit(_gh, api, push_path, token, deadline)
    verified_cands = _list_verified_runs(api, repo, token, deadline, log, initial=initial)
    mark("listings")
    verified_ids = {r["id"] for r in verified_cands}
    verified_event_by_id = {r["id"]: r.get("event") or "verified" for r in verified_cands}
    find_verified_for_tree, verified_passed_for_tree = _make_verified_matcher(
        api, repo, token, verified_cands, jobs_of, deadline, log,
    )

    def older_passes(unresolved):
        # Widen the window only after exhausting local evidence. Leave time for CAS checks.
        if sum(r["event"] == "merge_group" for r in verified_cands) < MG_RUNS_LOOKED_AT:
            return {}
        cutoff = deadline - 8
        extra = [r for r in _list_verified_runs(api, repo, token, cutoff, log, older=True)
                 if r["id"] not in verified_ids and r["run_number"] < run_number]
        if not extra:
            return {}
        targets = {}
        for sha, groups in unresolved:
            tree = _git("rev-parse", f"{sha}^{{tree}}").decode().strip()
            targets.setdefault(tree, set()).update(groups)
        remaining = set().union(*targets.values())
        found = {}

        def older_ids(rest):
            for candidate in rest:
                tree = _listed_tree(candidate)
                if tree is None:
                    break
                if targets.get(tree, set()) & remaining and _local_tree(candidate["head_sha"]) == tree:
                    yield candidate["id"]

        jobs_of.begin(cutoff)
        for i, r in enumerate(extra):
            if not remaining or time.monotonic() >= cutoff:
                break
            listed = _listed_tree(r)
            if listed is not None and listed not in targets:
                continue
            try:
                tree = _commit_tree(api, repo, token, cutoff, r["head_sha"])
                needed = targets.get(tree, set()) & remaining
                if not needed:
                    continue
                jobs_of.hints = older_ids(extra[i + 1:])
                jobs = jobs_of(r["id"])
                if not _plan_passed(jobs):
                    continue
                evidence = group_evidence(jobs)
                for k in needed:
                    if evidence.get(k) is None and _exact_runs(k, jobs):
                        found[k] = r["id"]
                        remaining.remove(k)
            except (OSError, ValueError, KeyError, TypeError) as e:
                log(f"older merge_group run {r['id']} unavailable ({e})")
                break
        return found

    def prior_runs(chain):
        yield chain
        if len(raw_runs) != 25 or time.monotonic() >= deadline - 8:
            return
        # Require an uninterrupted page boundary even if new pushes shifted the list.
        page = _gh(api, push_path + "&page=2", token, deadline)
        more = page.get("workflow_runs") or []
        if not more or more[0]["run_number"] >= raw_runs[-1]["run_number"]:
            return
        extended, _, _, prior = choose_baseline(raw_runs + more, jobs_of, repo, run_id, run_number)
        if extended == base and prior[:len(chain)] == chain:
            yield prior[len(chain):]

    verified_run, verified_jobs, verified_ev = find_verified_for_tree(head_tree)
    verified_passed: set[str] = set()
    if verified_run is not None:
        v_event = verified_run["event"]
        log(f"{v_event} tree match: run {verified_run['id']} (#{verified_run['run_number']}) at tree {head_tree[:12]}")
        verified_passed = {g for g in ALL_BOOL_KEYS if verified_ev.get(g) is None and _exact_runs(g, verified_jobs)}

    guards_verified = _job_problem(
        [j for j in verified_jobs if j.get("name") == "launcher-guards-and-harness"],
        "launcher-guards-and-harness", (HARNESS_RUN_STEP,),
    ) is None
    guards = not guards_verified
    tree_reused: set[str] = set()
    if verified_run is not None and verified_passed == set(ALL_BOOL_KEYS):
        v_event = verified_run["event"]
        out = {k: False for k in ALL_BOOL_KEYS}
        why = {k: f"passed in {v_event} run {verified_run['id']} at same tree {head_tree[:12]}" for k in ALL_BOOL_KEYS}
        tree_reused = set(ALL_BOOL_KEYS)
        try:
            listing = push.result()
            raw_runs = listing.get("workflow_runs") or []
        except Exception as e:
            log(f"main push runs lookup skipped after verified full pass ({type(e).__name__}: {e}); refreshing main CAS cache groups only")
            raw_runs = []
    else:
        listing = push.result()
        raw_runs = listing.get("workflow_runs") or []
        base, api_jobs, passed, prior_chain = choose_baseline(raw_runs, jobs_of, repo, run_id, run_number)
        mark("head and baseline")
        for x in passed:
            log(f"passed over {x}")

        out = {k: True for k in ALL_BOOL_KEYS}
        why = {k: "no earlier run of main given its jobs" for k in ALL_BOOL_KEYS}
        valid_base = False
        eligible = []
        if base is not None:
            sha = str(base.get("head_sha") or "")
            log(f"baseline: run {base['id']} (#{base['run_number']}, attempt {base.get('run_attempt')!r}, "
                f"{base.get('conclusion')!r}) at {sha!r}")
            valid_base = True
            if not re.fullmatch(r"[0-9a-f]{40}", sha) or sha == head:
                log("baseline's commit is not an earlier one: all")
                valid_base = False
            else:
                try:
                    _git("merge-base", "--is-ancestor", sha, "HEAD")
                except subprocess.CalledProcessError:
                    log("baseline's commit is not an ancestor of this one: all")
                    valid_base = False
            if valid_base:
                paths = paths_by_sha[sha] = _changes(sha, "HEAD")
                if base.get("conclusion") == "success" and base.get("run_attempt") == 1 and _plan_passed(api_jobs):
                    guards = guards and any(LAUNCHER_INPUT.match(p) for p in paths)
                log(f"{len(paths)} files changed since the baseline")
                if base.get("run_attempt") != 1:
                    evidence = {k: f"baseline run attempt {base.get('run_attempt')!r}" for k in ALL_BOOL_KEYS}
                else:
                    evidence = group_evidence(api_jobs)
                changed = _input_changes(paths)
                out, why = _apply_evidence(changed, evidence)
                if prior_chain or (verified_cands and not passed):
                    try:
                        reused = _reuse_skips(
                            prior_runs(prior_chain), base, api_jobs, jobs_of, head,
                            changed.keys() | verified_passed, deadline, eligible,
                            pr_passed_for_tree=verified_passed_for_tree if verified_cands else None, verified=verified_cands,
                        )
                        for k, passed_rid in reused.items():
                            out[k] = False
                            why[k] = f"passed in run {passed_rid}, skipped as planned in run {base['id']}, no input changed"
                            if passed_rid in verified_ids:
                                tree_reused.add(k)
                    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as e:
                        eligible.clear()
                        log(f"cannot verify earlier runs ({e}), using the baseline alone")
        else:
            log("no earlier run of main given its jobs: fallback to all for groups without merge_group/PR evidence")

        mark("reuse")
        head_disqualified: set[str] = set()
        if verified_run is not None:
            v_event = verified_run["event"]
            for k in ALL_BOOL_KEYS:
                if k in verified_passed:
                    out[k] = False
                    why[k] = f"passed in {v_event} run {verified_run['id']} at same tree {head_tree[:12]}"
                    tree_reused.add(k)
                elif not _planned_skip(k, verified_jobs):
                    out[k] = True
                    why[k] = f"{v_event} run {verified_run['id']} at same tree did not pass or cleanly skip: {verified_ev.get(k)}"
                    head_disqualified.add(k)

        remaining = {k for k in ALL_BOOL_KEYS if out[k] and k not in head_disqualified}
        if remaining and verified_cands and time.monotonic() < deadline:
            anc_changed_cache: dict[str, dict[str, str]] = {}
            jobs_of.begin()
            ancestors = _first_parent_ancestors(ANCESTOR_MG_DEPTH)
            for i, (anc_sha, anc_tree) in enumerate(ancestors):
                if not remaining or time.monotonic() >= deadline:
                    break
                jobs_of.hints = (rid for _, tree in ancestors[i + 1:]
                                 for rid in _local_match(verified_cands, tree))
                anc_passed = verified_passed_for_tree(anc_tree, remaining)
                if not anc_passed:
                    continue
                if anc_sha not in anc_changed_cache:
                    try:
                        if anc_sha not in paths_by_sha:
                            paths_by_sha[anc_sha] = _changes(anc_sha, "HEAD")
                        anc_changed_cache[anc_sha] = _input_changes(paths_by_sha[anc_sha])
                    except (OSError, subprocess.SubprocessError):
                        break
                anc_changed = anc_changed_cache[anc_sha]
                for k, passed_rid in anc_passed.items():
                    if k not in anc_changed:
                        ev_label = verified_event_by_id.get(passed_rid, "verified")
                        out[k] = False
                        why[k] = (
                            f"passed in {ev_label} run {passed_rid} at ancestor {anc_sha[:8]} "
                            f"(tree {anc_tree[:12]}), no input changed"
                        )
                        tree_reused.add(k)
                        remaining.discard(k)
                        if k == "test_harness" and not any(LAUNCHER_INPUT.match(p) for p in paths_by_sha[anc_sha]):
                            guards = False

        mark("ancestors")
        unresolved = [(sha, groups & remaining) for sha, groups in eligible if groups & remaining]
        if unresolved:
            for k, rid in older_passes(unresolved).items():
                out[k] = False
                why[k] = f"passed in older merge_group run {rid}, unchanged across planned skips"
                tree_reused.add(k)

    mark("older" if verified_passed != set(ALL_BOOL_KEYS) else "verified head")
    out["host_linux_bin_cache"] = False
    why["host_linux_bin_cache"] = "not needed"

    stale_check = {k for k in tree_reused if not out[k] and k in MAIN_CACHE_GROUPS}
    if (
        not any(out[k] for k in HOST_LINUX_BIN_CONSUMERS)
        and any(k in tree_reused for k in HOST_LINUX_BIN_CONSUMERS)
    ):
        stale_check.add("host_linux_bin")
    if stale_check:
        fresh = _fresh_main_cache_groups(raw_runs, repo, run_id, run_number, jobs_of, stale_check, now, deadline, log,
                                         paths_by_sha)
        stale = stale_check - fresh
        for k in sorted(stale):
            if k == "host_linux_bin":
                continue
            out[k] = True
            why[k] = "refreshing main CAS cache (no fresh push: main cache within 4h)"
        if "host_linux_bin" in stale:
            if any(out[k] for k in HOST_LINUX_BIN_CONSUMERS):
                why["host_linux_bin_cache"] = "covered by consumer running station-host-linux-bin"
            else:
                out["host_linux_bin_cache"] = True
                why["host_linux_bin_cache"] = (
                    "refreshing main CAS cache via station-host-linux-bin (no fresh push: main cache within 4h)"
                )
        elif "host_linux_bin" in fresh:
            why["host_linux_bin_cache"] = "station-host-linux-bin CAS cache is fresh on main"

    mark("cache")
    out["launcher_guards"] = out["test_harness"] or guards
    for k in ALL_BOOL_KEYS:
        log(f"{k}: {'run' if out[k] else 'skip'} ({why[k]})")
    log(f"host_linux_bin_cache: {'run' if out['host_linux_bin_cache'] else 'skip'} ({why['host_linux_bin_cache']})")
    return out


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


def schedule_plan(log, now_epoch: float | None = None) -> dict[str, bool]:
    """Daily idle skip on `schedule`: skip all jobs only if a completed attempt-1 `schedule` or full-pass
    `push` run on `main` at `HEAD` within 5 days actually executed and passed all work groups."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    all_true = {**{k: True for k in ALL_BOOL_KEYS}, "host_linux_bin_cache": False}
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"schedule: HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id = int(env["GITHUB_RUN_ID"])
    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?branch=main&per_page=20", token, deadline)
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("id") != run_id
                and r.get("event") in ("push", "schedule")
                and r.get("head_branch") == "main"
                and r.get("status") == "completed"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    for r in cands:
        if time.monotonic() >= deadline:
            break
        age = _run_age_seconds(r, now)
        if age is None or age > SCHEDULE_CACHE_MAX_AGE_S:
            break
        if r.get("head_sha") != head or r.get("conclusion") != "success":
            continue
        got = _gh(api, f"/repos/{repo}/actions/runs/{r['id']}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            continue
        ev = group_evidence(jobs)
        if all(ev.get(k) is None and _exact_runs(k, jobs) for k in ALL_WORK_KEYS):
            log(f"schedule: full-pass {r['event']} run {r['id']} succeeded at HEAD {head[:12]} ({int(age // 3600)}h ago); skipping all")
            return {**{k: False for k in ALL_BOOL_KEYS}, "host_linux_bin_cache": False}
    log(f"schedule: no fresh full-pass main run at HEAD {head[:12]} within 5 days: running all")
    return all_true


def portable_targets_of(res: dict[str, bool]) -> list[str]:
    targets: list[str] = []
    if res["host_portable_x64"]:
        targets.append("linux-x64")
    if res["host_portable_arm64"]:
        targets.append("linux-arm64")
    return targets


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def _emit_result(res: dict[str, bool]) -> None:
    for k in ALL_BOOL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    print(f"host_linux_bin_cache={'true' if res.get('host_linux_bin_cache') else 'false'}")
    print(f"launcher_guards={'true' if res.get('launcher_guards', res['test_harness']) else 'false'}")
    print(f"portable_targets={json.dumps(portable_targets_of(res), separators=(',', ':'))}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--all", action="store_true", help="Enable every job including c-sys-shims")
    mode.add_argument("--pr", action="store_true", help="Pull-request fast tiering (defer heavy e2e/portable/rows-parity/c-shims unless directly touched)")
    mode.add_argument("--queue-only", action="store_true", help="Diff-scoped queue-only suites (skip PR-covered unit/upkeep/harness/launcher-guards jobs)")
    mode.add_argument("--main", action="store_true", help="Plan a push to main using merge_group/PR tree evidence, main baseline, and 4h CAS freshness")
    mode.add_argument("--schedule", action="store_true", help="Daily idle skip: skip if a full-pass main run succeeded at HEAD within 5 days")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    args = ap.parse_args(argv)

    if args.schedule:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = schedule_plan(log)
        except Exception as e:
            log(f"schedule plan failed ({type(e).__name__}: {e}): all")
            res = {**{k: True for k in ALL_BOOL_KEYS}, "host_linux_bin_cache": False}
        _emit_result(res)
        return 0

    if args.main:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = main_push(log)
        except Exception as e:
            log(f"main plan failed ({type(e).__name__}: {e}): all")
            res = {**{k: True for k in ALL_BOOL_KEYS}, "host_linux_bin_cache": False}
        _emit_result(res)
        return 0

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all, pr=args.pr, queue_only=args.queue_only)
    res["host_linux_bin_cache"] = False
    res["launcher_guards"] = (
        False
        if args.queue_only
        else (args.all or res["test_harness"] or any(LAUNCHER_INPUT.match(p) for p in paths))
    )
    _emit_result(res)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
