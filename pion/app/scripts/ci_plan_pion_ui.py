#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-ui.yml`.

Given newline-separated changed repo-relative paths on stdin (or `--all` for
`workflow_dispatch`, `workflow_call`, or git diff errors), emits `key=true|false`
lines for `GITHUB_OUTPUT`; `--main` plans a push to `main` (below):

  ui_check             pion-ui-check (static gates incl. the three-way shell contract, pionc check, pion/ui +
                       core app tests + sf motion, wasm32 of pion/ui and the app's core)
  ui_smoke             pion-app-sfapp-smoke (stillfail + sfstorybook + sfapp smoke/craftsmanship)
  ui_suites            7 heavy pure-UI/app Linux test runs (no pion/client-core, base or rules; the plugins'
                       protocol and registry, which settings links, are theirs)
  host                 pion-app-host-build (Linux sffilm + stillfail_host + the Pion core's Linux link + Android arm64)
  host_win             pion-app-host-windows + pion-app-host-windows-arm64 (stillfail_host's x64 and ARM64 links)
  web_build            pion-app-web-build (`build-stillfail.sh web`: stillfail_web.wasm over pion/ui and pion/app, core.wasm
                       over the client core's production sources, then test-stillfail-web.mjs and cold-start-web.mjs;
                       merge_group packs it for pipeline.yml's app-web, `ci_mq_artifact.py`'s `web`)
  client_core_test     pion-client-core-test (pion/client-core's format and tests, the structure gate, the generators'
                       checks (math font included) and the secure natives)
  rules_sched          pion-rules-sched (pion/rules and pion/sched, amd64 and arm64)
  client_core_contract pion-client-core-contract (live contract against cloud/src and the Pion station; core_gate's view-work,
                       pc-scale, perf and budgets, the replay audit, math drawing and the allocation gate;
                       the client core's web packages to wasm32)
  fullstack            pion-app-fullstack (`pion/fullstack`: the app over the real core over the station's own
                       store and reads), run where any of them changes

Fail-open: `--all` sets every output to `true`. On branch pushes, any change to
the workflow file or shared Pion toolchain bootstrap scripts also sets all
outputs to `true`.

On `pull_request` (`--event pull_request`), fast feedback (`ui_check`, `ui_smoke`,
`client_core_test`, `rules_sched`) stays enabled while heavy `host`, `host_win`, `web_build`, `ui_suites`,
`client_core_contract`, and `fullstack` only run when their direct inputs change; `merge_group`
runs the full diff plan.

On a push to main, first check recent completed same-repo `merge_group` runs (attempt 1) whose
commit `tree.sha` matches `HEAD^{tree}`: skip passing groups unless main must refresh their caches.
For any remaining groups, fall back to the main push baseline and up to 16 consecutive clean
planned skips (checking each segment diff separately, fail-open on any failure or unmapped input).

On `schedule` (`--schedule`), perform a per-group 5-day cache freshness check for cache-writing
groups only (excluding motion and contract jobs): skip a group when a recent completed
attempt-1 `push`/`schedule` run on `main` actually executed and passed its cache-writing jobs within
5 days with no changed inputs since; otherwise warm that group.

Main also checks MAIN_INPUTS and unmapped paths in each job's checkout. A workflow or toolchain change,
a repeat attempt of this run, or an unverified baseline commit prevents baseline reuse.
A rerun can warm main caches but cannot prove that tests passed for a later push.
A group that main runs only to refresh its caches, and whose tests the merge queue passed at HEAD's own tree, also
gets `<group>_build_only=true` (BUILD_ONLY_GROUPS): its jobs then build the UI tests and run none. A missing or other
value runs the tests, so only `--main` ever says it. For client_core_test it says `client_core_test_queue_sha=<commit>`
instead: HEAD, or the last commit the queue tested since which no input changed, whose test snapshot the job then takes.
Log each decision. With vars.PION_UI_MAIN_PLAN set to `off`, run all. With `shadow`, log the plan and run all.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from contextvars import ContextVar
import fnmatch
from functools import cache, lru_cache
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

ALL_KEYS = (
    "ui_check",
    "ui_smoke",
    "ui_suites",
    "host",
    "host_win",
    "client_core_test",
    "rules_sched",
    "client_core_contract",
    "fullstack",
    "web_build",
)

ALL_TRIGGER_EXACT = frozenset({
    ".github/workflows/pion-ui.yml",
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
    "pion/app/scripts/check-toolchain.sh",
    "pion/app/scripts/ci_build_pion_toolchain.sh",
    "pion/app/scripts/ci_plan_pion_ui.py",
    "pion/app/scripts/ci_src_hash.py",
    "scripts/pion-fetch-retry.sh",
})

SCHED_INPUTS = (
    "pion/sched/",
    "pion/plugin_sdk/examples/sched_vn_affinity/",
    "pion/plugin_sdk/examples/sched_model_router/",
)

RULES_SCHED_SHARED_PREFIXES = (
    "pion/base/",
    "pion/rules/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

RULES_SCHED_MANIFESTS = frozenset({
    "pion/plugin_sdk/pion.toml",
    "pion/plugin_sdk/pion.lock",
})

# The plugins' workspaces' manifests, which plugin_registry and plugin_proto (core_runtime and stillfail_web link both)
# take their dependencies from: the web build in the queue too (main holds every group to them, MAIN_INPUTS)
PLUGIN_MANIFESTS = frozenset({
    "pion/plugin_registry/pion.toml",
    "pion/plugin_registry/pion.lock",
    "pion/plugin_sdk/pion.toml",
    "pion/plugin_sdk/pion.lock",
})

# (the plugins' registry and protocol: the client core's sync links them, so the app, its hosts and the core's tests
# do too, as pion/sched's sched_plugin does)
CLIENT_CORE_PREFIXES = (
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# (the app's recorded sessions: `pion/client-core/test/sfreplay-audit.test.mjs` replays them through both cores)
APP_RECORDINGS = (
    "pion/app/e2e/traces/",
    "pion/app/e2e/tapes/",
)

# (the full-stack test (`pion/fullstack`) and the station's store and reads it runs the app over)
FULLSTACK_PREFIXES = (
    "pion/fullstack/",
    "pion/station/packages/",
    "pion/station-main/packages/station_store/",
    "pion/station-main/packages/station_ops/",
    "pion/station-main/packages/station_common/",
    "pion/station-main/packages/station_sys/",
)

# (what of them the app's settings links itself, whatever the core: a plugin ask's card works out what a plugin may do)
APP_PLUGIN_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# Modules the core's web callers share, beside client/i18n and shared.
CORE_SHARED = frozenset({
    "client/base64.ts", "client/calendar.ts", "client/client-auth.ts", "client/collate.ts", "client/delta-apply.ts",
    "client/device-topics.ts", "client/format.ts", "client/host-sql.ts", "client/json.ts", "client/whitespace.ts",
})

CONTRACT_PREFIXES = (
    "cloud/src/",
    "web/public/avatars/",
    "client/i18n/",
    "shared/",
)

CONTRACT_EXACT = frozenset({
    "station/test/fixtures/vault-vectors.json",
    "pion/station-host/host_sessions/src/runtime_compat.pion",
    "pion/station-host/host_sessions/src/plugins_door.pion",
    "pion/station-host/host_sessions/src/plugin_chats.pion",
    "pion/station-host/host_sessions/src/move_member.pion",
    "pion/station-host/host_sessions/src/member_reads.pion",
    "pion/station-host/host_sessions/src/git_identities.pion",
    "pion/station-host/host_sessions/src/switch_station.pion",
    "pion/station-host/host_plugins/src/install.pion",
    "pion/station-host/host_plugins/src/asks.pion",
    "pion/station-host/host_sessions/src/scheduling_door.pion",
    "pion/station-host/host_mesh/src/hub_marks.pion",
    "pion/station-host/host_mesh/src/member.pion",
    "pion/station-host/host_mesh/src/member_builds.pion",
    "pion/station-host/host_sessions/src/member_events.pion",
    "pion/station-host/host_sessions/src/member_move.pion",
    "pion/station-host/host_sessions/src/member_session_preview.pion",
    "pion/station-host/host_sessions/src/members.pion",
    "pion/station-host/host_sessions/src/move_tool_plan.pion",
    "pion/station-host/host_sessions/src/presets_routes.pion",
    "pion/station-host/host_sessions/src/profiles_pace_job.pion",
    "pion/station-host/host_sessions/src/projects_batch.pion",
    "pion/station-host/host_sessions/src/projects_organize.pion",
    "pion/station-host/host_mesh/src/ws_records_plane.pion",
    "pion/station-host/host_vault/src/member_routes.pion",
    "pion/station-main/packages/station_vault/src/routes.pion",
    "pion/station/packages/reader_serve/src/proto.pion",
    "pion/station/packages/readops_core/src/changed.pion",
})


# What a push to main also holds each group to: inputs its jobs read that a branch's plan leaves out (a branch's
# workflow paths do not trigger on all of them either; main's diff since its last run takes them in), each a prefix
# (ending "/") or a file. Found by test_ci_plan_pion_ui.py's reading of each job: the files it names, the actions it
# uses and the Pion packages it builds, with what they depend on.
MAIN_INPUTS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    # (what the app's UI links itself whatever the core: its words and their JSON, the shell its on-device
    # speech-to-text provider reaches the network by, and their workspaces' manifests)
    # (and the core's bus its frames come on, `core_bus`, which the app's `core` takes them off whatever the host)
    # (and the workspace records the app reads, `ws_records`, with the rules package it is made of)
    (("pion/client-core/packages/i18n/", "pion/client-core/packages/words/", "pion/base/packages/base_codec/",
      "pion/client-core/packages/core_bus/", "pion/base/packages/shell/",
      "pion/client-core/pion.toml", "pion/client-core/pion.lock", "pion/base/pion.toml", "pion/base/pion.lock",
      "pion/rules/packages/ws_records/", "pion/rules/packages/form/", "pion/rules/pion.toml", "pion/rules/pion.lock"),
     ("ui_smoke", "ui_suites")),
    # (the manifests of the plugins' workspaces, which their packages above take their dependencies from)
    (("pion/plugin_registry/pion.toml", "pion/plugin_registry/pion.lock"),
     ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "client_core_test", "client_core_contract", "fullstack",
      "web_build")),
    (("pion/plugin_sdk/pion.toml", "pion/plugin_sdk/pion.lock"),
     ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "client_core_test", "rules_sched", "client_core_contract", "fullstack",
      "web_build")),
    # (the full-stack journeys: over the UI's workspace)
    (("pion/ui/pion.toml", "pion/ui/pion.lock"), ("fullstack",)),
    # (the workspace `sqlite_ffi` takes its dependencies from: every host links it through `sql_native`)
    (("pion/station/pion.toml", "pion/station/pion.lock"),
     ("ui_check", "host", "host_win", "client_core_test", "client_core_contract", "fullstack")),
    (("pion/station-main/pion.toml", "pion/station-main/pion.lock"), ("fullstack",)),
    # (the Node of every job that builds the app, runs the cores' node tests, or fetches prebuilt natives with
    # scripts/native.ts, including pion-app-host-windows-arm64's real-SQLite WAL worker test)
    ((".node-version", ".github/actions/node/", "scripts/native.ts"),
     ("web_build", "host", "host_win", "client_core_test", "client_core_contract")),
    # (pion-ui-check's test of this planner reads native.ts's shell)
    (("scripts/native.ts",), ("ui_check",)),
    ((".github/ensure-win-unzip.sh",), ("host_win",)),
    ((".github/actions/ensure-sqlite-dev/",), ("fullstack",)),
    (("scripts/with-timeout.sh",), ("client_core_test",)),
    # (dynamically invoked by station/src/updates/release.ts when applying deltas from a checkout)
    (("scripts/delta.ts",), ("client_core_contract",)),
    # (the root's package.json and pnpm-lock.yaml)
    (("package.json", "pnpm-lock.yaml"), ("client_core_contract",)),
    # (the native shell the live contract and Windows real-SQLite WAL worker test link, `scripts/native.ts`'s `shell`
    # part, made of these: native.ts reads them by git whatever the checkout holds)
    (("client/shell/", "libs/mesh-transport/", "client/Cargo.toml", "client/Cargo.lock", "vendor/"),
     ("client_core_contract", "host_win")),
)


_WIN_SEGMENT_RE = re.compile(r"(?:^|[/._-])win(?:32|64|dows)?(?:[/._-]|$)")


def _is_win_specific(p: str) -> bool:
    if p in (".github/win-warm.py", ".github/ensure-win-unzip.sh", "bin/stillfail.ps1"):
        return True
    if p.endswith(".ps1"):
        return True
    if p.startswith(("pion/app/windows/", "pion/app/e2e/win/")):
        return True
    if p.startswith(("pion/app/native/", "pion/app/packages/stillfail_host/", "pion/app/scripts/")):
        return bool(_WIN_SEGMENT_RE.search(p.lower()))
    return False


def _is_ui_suites_pr_direct(p: str) -> bool:
    return (
        p.startswith(".github/actions/linux-linker/")
        or p in (
            "pion/app/scripts/ci_run_replay_motion.sh",
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/pages-test-weights.json",
            "pion/app/scripts/realsize-weights.json",
            "pion/app/scripts/replay-flows-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        )
        or p.startswith("pion/app/e2e/")
    )


# What a pull request runs the web build for: the web host's own sources and the scripts that build, test and pack it
# (the client core and the UI's shared packages wait for merge_group, as they do for host and ui_suites).
_WEB_BUILD_PR_DIRECT_EXACT = frozenset({
    "pion/app/scripts/build-stillfail.sh",
    "pion/app/scripts/ci_core_wasm_hash.py",
    "pion/app/scripts/ci_mq_artifact.py",
    "pion/app/scripts/cold-start-web.mjs",
    "pion/app/scripts/fetch-web-worker-deps.mjs",
    "pion/app/scripts/memory-idb.mjs",
    "pion/app/scripts/test-stillfail-web.mjs",
    "pion/app/scripts/web-words.mjs",
    "pion/app/scripts/word-tables.mjs",
    "pion/app/packages/settings/src/words_fetched.pion",
    "pion/app/packages/sfbase/src/words_fetched.pion",
    # (invar's SFDELTA1 decoder the service worker carries: build-stillfail.sh web refuses a copy unlike the pinned invar's)
    "web/vendor/invar-wasm-delta.mjs",
    "web/src/app/boot-fetch.ts",
    "package.json",
    "pnpm-lock.yaml",
})


def _is_web_build_pr_direct(p: str) -> bool:
    return p in _WEB_BUILD_PR_DIRECT_EXACT or p.startswith((
        "pion/app/packages/stillfail_web/",
        "pion/app/web/",
        "pion/ui/packages/sf_assets_web/",
        "web/src/core/",
    ))


def _is_fullstack_pr_direct(p: str) -> bool:
    return p.startswith(("pion/fullstack/", ".github/actions/linux-linker/"))


_HOST_PR_DIRECT_EXACT = frozenset({
    "pion/app/scripts/check-android-java.py",
    "pion/app/scripts/check-native-host.sh",
    "pion/app/scripts/check-terminal.sh",
    "pion/app/scripts/check-zero-hermes.sh",
    "pion/app/scripts/linux.sh",
    "pion/app/scripts/env.sh",
    "pion/app/scripts/link-stillfail.sh",
    "pion/app/scripts/build-stillfail.sh",
    "pion/app/scripts/core-init-sym.sh",
    "pion/app/scripts/android-pion.sh",
    "pion/app/pion.toml",
    "pion/app/pion.lock",
    "pion/ui/pion.toml",
    "pion/ui/pion.lock",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/base/pion.toml",
    "pion/base/pion.lock",
    "pion/station/pion.toml",
    "pion/station/pion.lock",
})


def _is_host_pr_direct(p: str) -> bool:
    if p in _HOST_PR_DIRECT_EXACT:
        return True
    if p.startswith((
        "pion/app/android/",
        ".github/actions/linux-linker/",
        "pion/app/native/",
        "pion/app/packages/stillfail_host/",
        "pion/app/packages/sffilm/",
        "pion/ui/packages/sf_assets_data/",
        "pion/client-core/packages/core_abi/",
        "pion/client-core/packages/sql_native/",
        "pion/station/packages/sqlite_ffi/",
        ".github/actions/apt/",
    )):
        return True
    if p.startswith(("pion/ui/", "pion/app/")) and "/native/" in p:
        return True
    return False


_CONTRACT_PR_DIRECT_EXACT = frozenset({
    "scripts/native.ts",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "package.json",
    "pnpm-lock.yaml",
    "client/math/font.json",
})


CORE_TEST_INPUTS = (
    "pion/client-core/test/",
    "pion/client-core/packages/core_gate/",
    "pion/client-core/packages/gate_session/",
    "pion/client-core/packages/pc_alloc_gate/",
)

# Packages of the core the web's core.wasm (core_runtime's [dependencies]) never links: the native hosts' SQLite driver
# and the engine that links it, the real SQLite its tests run on, and test drivers (test_ci_plan_pion_ui.py holds them
# out of core_runtime's production closure).
WEB_BUILD_CORE_EXCLUDED = (
    "pion/client-core/packages/sql_native/",
    "pion/client-core/packages/sqlite_shell/",
    "pion/client-core/packages/core_runtime_direct/",
    "pion/client-core/packages/live_shell_smoke/",
    "pion/client-core/packages/alloc_gate/",
)


def _is_contract_pr_direct(p: str) -> bool:
    return (
        p.startswith(CONTRACT_PREFIXES)
        or p.startswith(".github/actions/linux-linker/")
        or p in CONTRACT_EXACT
        or p in CORE_SHARED
        or p in _CONTRACT_PR_DIRECT_EXACT
        or p.startswith(CORE_TEST_INPUTS)
        or p.startswith(APP_RECORDINGS)
        or p.startswith((
            "pion/client-core/packages/sync/",
            "pion/client-core/packages/protocol/",
            "pion/client-core/packages/core_runtime/",
            "pion/client-core/packages/core_runtime_direct/",
            "pion/client-core/packages/sql_native/",
            "pion/client-core/packages/core_bus/",
            "pion/client-core/packages/vault/",
            "pion/client-core/packages/alloc_gate/",
            "pion/ui/packages/sf_assets_data/",
            "pion/base/packages/wire/",
            "pion/base/packages/base_codec/",
            "pion/rules/",
            "pion/plugin_registry/",
            "pion/plugin_sdk/",
            ".github/actions/node/",
        ))
    )


_COVERAGE_LEDGER_SKIP_APP_PACKAGES = frozenset({
    "sffixture",
    "sfrealsize",
    "sfreplay",
    "sfreplay_flows",
    "sfstorybook",
    "sfstories",
    "sfapptest",
    "sfapp_realsize",
    "sfapp_pages_test",
    "sf_smoke",
    "sfkept",
    "sfscreens",
    "sffilm",
})


def _is_coverage_ledger_app_input(p: str) -> bool:
    """Match `pion/client-core/scripts/coverage-ledger.mjs` (`scanUiSubscribedTopics` + `scanSfreplayRecordings`)."""
    if p.startswith("pion/app/packages/sfreplay_flows/src/"):
        return p.endswith(".pion")
    if p.startswith("pion/app/packages/sfkept/src/"):
        return p.endswith((".pion", ".json"))
    if not p.startswith("pion/app/packages/") or not p.endswith(".pion"):
        return False
    parts = p[len("pion/app/packages/"):].split("/")
    if len(parts) < 2 or any(d in _COVERAGE_LEDGER_SKIP_APP_PACKAGES for d in parts[:-1]):
        return False
    base = parts[-1]
    return "_test" not in base and "_wbtest" not in base and "fixture" not in base


# Packages tested in `pion-ui-check`'s `pionc test --release --json pion/app -p ...` command.
_UI_CHECK_APP_TEST_PACKAGES = frozenset({
    "core",
    "sfscreens",
    "sfapp_assets_native",
    "sfcore",
    "sfbase",
    "app_state",
    "settings",
    "sfgraphic",
    "sfnoel",
    "sffixture",
    "sfreplay",
    "sfdesk",
    "sf_smoke",
    "sfkept",
})

# Leaf or specialized `pion/app/packages/<pkg>/` directories whose full consumer set is narrower than the whole app
# (unknown new packages continue to fail open).
_APP_LEAF_PACKAGE_GROUPS: dict[str, tuple[str, ...]] = {
    "sfapp_realsize": ("ui_suites",),
    "sfrealsize": ("ui_suites",),
    "sfapp_pages_test": ("ui_suites",),
    # `sf_smoke` (tested in `pion-ui-check`) dev-depends on `sfapptest`.
    "sfapptest": ("ui_check", "ui_suites"),
    "sfreplay_flows": ("ui_suites",),
    "sfstorybook": ("ui_smoke",),
    "stillfail_web": ("web_build", "fullstack"),
    "sffilm": ("host",),
    "stillfail_host": ("ui_check", "host", "host_win"),
}

# Explicit consumer groups for existing `pion/app/scripts/*` files (excluding `ALL_TRIGGER_EXACT`; unknown new files under
# `pion/app/scripts/` continue to fail open).
_APP_SCRIPT_GROUPS: dict[str, tuple[str, ...]] = {
    "pion/app/scripts/android-pion.sh": ("ui_check", "host"),
    "pion/app/scripts/android.sh": ("ui_check",),
    "pion/app/scripts/bench-android.sh": ("ui_check",),
    "pion/app/scripts/bench.sh": ("ui_check",),
    "pion/app/scripts/beta.sh": ("ui_check",),
    "pion/app/scripts/build-stillfail.sh": ("ui_check", "web_build", "host", "host_win"),
    "pion/app/scripts/check-android-java.py": ("ui_check", "host"),
    "pion/app/scripts/check-hygiene.sh": ("ui_check",),
    "pion/app/scripts/check-invar-pin.sh": ("ui_check",),
    "pion/app/scripts/check-native-host.sh": ("ui_check", "host", "host_win"),
    "pion/app/scripts/check-shell-syntax.py": ("ui_check",),
    "pion/app/scripts/check-terminal.sh": ("ui_check", "host"),
    "pion/app/scripts/check-window-globals.py": ("ui_check",),
    "pion/app/scripts/check-zero-hermes-test.sh": ("ui_check",),
    "pion/app/scripts/check-zero-hermes.sh": ("ui_check", "host"),
    "pion/app/scripts/ci-upgrade-preflight.sh": ("ui_check",),
    "pion/app/scripts/ci_core_reach.py": ("ui_check", "client_core_test"),
    "pion/app/scripts/ci_core_tests.py": ("ui_check", "client_core_test"),
    "pion/app/scripts/ci_mq_artifact.py": ("ui_check", "web_build", "host", "host_win", "client_core_test"),
    "pion/app/scripts/ci_run_replay_motion.sh": ("ui_check", "ui_suites"),
    "pion/app/scripts/ci_run_sharded_tests.py": ("ui_check", "ui_smoke", "ui_suites", "fullstack"),
    "pion/app/scripts/cold-start-web.mjs": ("web_build",),
    "pion/app/scripts/core-init-sym.sh": ("ui_check", "web_build", "host", "host_win"),
    "pion/app/scripts/core.sh": ("ui_check",),
    "pion/app/scripts/env.sh": ("ui_check", "web_build", "host", "host_win"),
    "pion/app/scripts/film.sh": ("ui_check",),
    "pion/app/scripts/helper-signature.sh": ("ui_check",),
    "pion/app/scripts/ios-bundle.sh": ("ui_check",),
    "pion/app/scripts/ios-notify-gate.sh": ("ui_check",),
    "pion/app/scripts/ios-product-test.sh": ("ui_check",),
    "pion/app/scripts/ios.sh": ("ui_check",),
    "pion/app/scripts/link-stillfail.sh": ("ui_check", "web_build", "host", "host_win"),
    "pion/app/scripts/linux.sh": ("ui_check", "host"),
    "pion/app/scripts/mac-app.sh": ("ui_check",),
    "pion/app/scripts/mac-dmg-test.sh": ("ui_check",),
    "pion/app/scripts/mac-dmg.sh": ("ui_check",),
    "pion/app/scripts/mac-icon.swift": ("ui_check",),
    "pion/app/scripts/mac-sign-station-tar.sh": ("ui_check",),
    "pion/app/scripts/memory-idb.mjs": ("web_build",),
    "pion/app/scripts/pages-motion-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/pages-test-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/win_git_cache.py": ("ui_check", "host_win"),
    "pion/app/scripts/pion_git_checkouts.sh": ("ui_check", "host_win"),
    "pion/app/scripts/prune_pion_git_cache.py": ("ui_check", "host_win", "client_core_test", "fullstack"),
    "pion/app/scripts/realsize-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/replay-flows-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/replay-motion-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/rerecord.sh": ("ui_check", "ui_suites"),
    "pion/app/scripts/sfapp-smoke-weights.json": ("ui_smoke",),
    "pion/app/scripts/sfstorybook_known_upstream_red.json": ("ui_smoke",),
    "pion/app/scripts/ci_core_wasm_hash.py": ("web_build",),
    "pion/app/scripts/fetch-web-worker-deps.mjs": ("web_build",),
    "pion/app/scripts/test-stillfail-web.mjs": ("web_build",),
    "pion/app/scripts/test_check_android_java.py": ("ui_check",),
    "pion/app/scripts/test_check_shell_syntax.py": ("ui_check",),
    "pion/app/scripts/test_ci_core_reach.py": ("ui_check",),
    "pion/app/scripts/test_ci_core_tests.py": ("ui_check",),
    "pion/app/scripts/test_ci_mq_artifact.py": ("ui_check",),
    "pion/app/scripts/test_ci_plan_pion_ui.py": ("ui_check",),
    "pion/app/scripts/test_ci_run_sharded_tests.py": ("ui_check",),
    "pion/app/scripts/test_pion_git_checkouts.py": ("ui_check",),
    "pion/app/scripts/test_prune_pion_git_cache.py": ("ui_check",),
    "pion/app/scripts/testflight-asc.sh": ("ui_check",),
    "pion/app/scripts/testflight-guard-test.sh": ("ui_check",),
    "pion/app/scripts/testflight-guard.sh": ("ui_check",),
    "pion/app/scripts/testflight-product-test.sh": ("ui_check",),
    "pion/app/scripts/testflight-product.sh": ("ui_check",),
    "pion/app/scripts/testflight-sign-test.sh": ("ui_check",),
    "pion/app/scripts/testflight-sign.sh": ("ui_check",),
    "pion/app/scripts/testflight.sh": ("ui_check",),
    "pion/app/scripts/ui-motion-weights.json": ("ui_check", "ui_suites"),
    "pion/app/scripts/web-app.sh": ("ui_check",),
    "pion/app/scripts/win-compiler.sh": ("ui_check", "host_win"),
    "pion/app/scripts/win.sh": ("ui_check", "host_win"),
    "pion/app/scripts/window-globals-baseline.json": ("ui_check",),
}

# Existing non-.sh files in `pion/app/scripts/` not referenced by any `pion-ui.yml` job or `pion-ui-check` test.
_APP_SCRIPT_IGNORED = frozenset({
    "pion/app/scripts/film-pairs.py",
    "pion/app/scripts/gen-carried.mjs",
    "pion/app/scripts/ios-notify-corpus.mjs",
    "pion/app/scripts/ios-notify-test.m",
    "pion/app/scripts/ios-product-test.m",
    "pion/app/scripts/mac-dmg-bg.swift",
    "pion/app/scripts/mac-dmg-layout.py",
    "pion/app/scripts/mac_dmg_layout_test.py",
    "pion/app/scripts/switches_known_upstream_red.json",
    "pion/app/scripts/test-pdf-web.mjs",
    "pion/app/scripts/test_bench_android.py",
    "pion/app/scripts/test_film_pairs.py",
    "pion/app/scripts/trace.mjs",
    "pion/app/scripts/trace_test.mjs",
    "pion/app/scripts/waitfor.mjs",
})


def _app_package_name(p: str) -> str | None:
    if not p.startswith("pion/app/packages/"):
        return None
    rest = p[len("pion/app/packages/"):]
    pkg, sep, _ = rest.partition("/")
    return pkg if sep and pkg else None


def plan_paths(paths: list[str], force_all: bool = False, main: bool = False, event: str | None = None) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_KEYS}

    out = {k: False for k in ALL_KEYS}
    for p in paths:
        # (a name as git gives it, never stripped: a space or line break in it is part of another file's name)
        if not p:
            continue

        is_core_or_base_test = p.endswith("_test.pion") and p.startswith((
            "pion/client-core/packages/",
            "pion/base/packages/",
        ))

        if main and not is_core_or_base_test:
            for inputs, groups in MAIN_INPUTS:
                if any(p.startswith(i) if i.endswith("/") else p == i for i in inputs):
                    for k in groups:
                        out[k] = True
            if _is_coverage_ledger_app_input(p):
                # (the app's sources and replay/kept inputs read by coverage-ledger.mjs in `sfreplay-audit`)
                out["client_core_contract"] = True

        if p in ALL_TRIGGER_EXACT:
            return {k: True for k in ALL_KEYS}

        app_pkg = _app_package_name(p)
        handled_narrow = False

        if is_core_or_base_test:
            out["client_core_test"] = True
            if p.startswith(RULES_SCHED_SHARED_PREFIXES):
                out["rules_sched"] = True
            handled_narrow = True
        elif p in _APP_SCRIPT_IGNORED:
            handled_narrow = True
        elif p in _APP_SCRIPT_GROUPS:
            for k in _APP_SCRIPT_GROUPS[p]:
                out[k] = True
            handled_narrow = True
        elif p.startswith("pion/ui/packages/") and p.endswith("_test.pion"):
            out["ui_check"] = True
            handled_narrow = True
        elif app_pkg is not None and app_pkg in _APP_LEAF_PACKAGE_GROUPS:
            if app_pkg == "stillfail_host" and p.startswith("pion/app/packages/stillfail_host/src/") and p.endswith("_test.pion"):
                out["host"] = True
            else:
                for k in _APP_LEAF_PACKAGE_GROUPS[app_pkg]:
                    out[k] = True
                if app_pkg == "sfreplay_flows" and _is_coverage_ledger_app_input(p):
                    out["client_core_contract"] = True
            handled_narrow = True
        elif app_pkg is not None and p.endswith("_test.pion"):
            if app_pkg in _UI_CHECK_APP_TEST_PACKAGES:
                out["ui_check"] = True
                handled_narrow = True
            elif app_pkg == "sfapp":
                out["ui_smoke"] = True
                out["ui_suites"] = True
                if p.endswith("/kept_styles_wbtest_test.pion"):
                    out["ui_check"] = True
                handled_narrow = True
            elif app_pkg == "stillfail":
                out["ui_smoke"] = True
                handled_narrow = True
            elif app_pkg == "sfpages":
                out["ui_suites"] = True
                if p.endswith("/kept_styles_wbtest_test.pion"):
                    out["ui_check"] = True
                handled_narrow = True

        if handled_narrow:
            pass
        elif p == "pion/ui/packages/sf_assets_data/src/math_glyphs.gz":
            # Only `math_glyphs.gz` is read by `gen-math-font.mjs` (client_core_test) and
            # `math-drawing.test.mjs` (client_core_contract); the other files in sf_assets_data
            # (`icon_data.pion`, `font_assets.pion`, `jetbrains_mono.ttf`, `math_glyphs.pion`,
            # `pion.toml`) fall through to `pion/ui/` below.
            out["ui_check"] = True
            out["ui_smoke"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["web_build"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith("pion/app/android/"):
            out["host"] = True
        elif p.startswith(("pion/ui/", "pion/app/")):
            # (the Wasm VM mini-programs run on is pion-packages' `wasm_vm`, pinned by pion/app's pion.toml and
            # pion.lock; pion/wasm_vm, its spec runner, benches and fixtures, is pion-wasm-vm.yml's alone)
            out["ui_check"] = True
            out["ui_smoke"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["web_build"] = True
            if p.startswith(APP_RECORDINGS):
                # (the app's recordings, which `sfreplay-audit` replays through both cores in the contract job)
                out["client_core_contract"] = True
        elif p == "client/math/font.json":
            # (`gen-math-font.mjs --check` in pion-client-core-test, the math drawing suite in the contract job)
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CORE_TEST_INPUTS):
            # (`core_gate`: the gates' own driver, run by the contract job alone (`sfreplay-rpc`, `view-work`, `pc-scale`,
            # `perf`, `budgets`, `math.drawing`) and the scale gate, linked by no app; the tests' sources and data are
            # read by both jobs)
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p == "pion/client-core/test/shell-contract-parity.test.mjs" or p.startswith("pion/client-core/test/live-contract-"):
                # (the second: `test_ci_plan_pion_ui.py` holds this workflow to the station sources the live contract reads)
                out["ui_check"] = True
        elif p.startswith("pion/station/packages/sqlite_ffi/"):
            # (linked by every app host through `sql_native` (the core's SQLite in the process), by core_gate and
            # sqlite_shell in client_core_test/client_core_contract, and by pion/fullstack; the web's core.wasm reads
            # the page's SQLite, sqlite_shell being core_runtime's dev-dependency alone)
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CLIENT_CORE_PREFIXES):
            # (the web's core.wasm is core_runtime built to wasm32: every production source of the core and what it
            # links; its tests, gates and drivers are taken above)
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            if not p.startswith(WEB_BUILD_CORE_EXCLUDED):
                out["web_build"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p.startswith(RULES_SCHED_SHARED_PREFIXES):
                out["rules_sched"] = True
            if p.startswith(APP_PLUGIN_PREFIXES):
                out["ui_smoke"] = True
                out["ui_suites"] = True
        elif p.startswith(SCHED_INPUTS) or p in RULES_SCHED_MANIFESTS:
            # (the scheduler's own workspace, its example plugin, and the plugin_sdk manifests:
            # no UI, host or contract depends on them; tested in pion-rules-sched alone)
            out["rules_sched"] = True
        elif p == "bin/stillfail.ps1" or p == ".github/test_win_warm.py":
            out["ui_check"] = True
        elif p == ".github/win-warm.py":
            out["ui_check"] = True
            out["host_win"] = True
        elif p.startswith(".github/actions/apt/"):
            out["host"] = True
        elif p.startswith(".github/actions/linux-linker/"):
            for k in (
                "ui_check",
                "ui_smoke",
                "ui_suites",
                "host",
                "client_core_test",
                "rules_sched",
                "client_core_contract",
                "fullstack",
            ):
                out[k] = True
        elif p.startswith(".github/actions/node/"):
            # (and the web build's Node, which runs native.ts for ghostty-vt.wasm)
            out["client_core_test"] = True
            out["client_core_contract"] = True
            out["web_build"] = True
        elif p.startswith("client/shell/src/"):
            # (the shell's ops: pion-ui-check's shell contract, `pion/client-core/test/shell-contract-parity.test.mjs`,
            # beside net_ops.pion's own core changes above)
            out["ui_check"] = True
        elif p == "client/Cargo.lock":
            # (the bundled SQLite's version, which pion-ui-check's check-structure.mjs holds: rule 25)
            out["ui_check"] = True
        elif p == "scripts/native.ts":
            # (the contract's shell, and the web bundle's ghostty-vt.wasm, which build-stillfail.sh web fetches with it)
            out["client_core_contract"] = True
            out["web_build"] = True
        elif p == "web/vendor/invar-wasm-delta.mjs":
            # (build-stillfail.sh web holds it byte for byte to the pinned invar's web/wasm-delta.mjs)
            out["web_build"] = True
        elif p == "shared/ops.ts" or p.startswith("shared/shapes/"):
            # (pion-ui-check's check-structure.mjs reads the operations' contracts and the clients' runtimes there)
            out["ui_check"] = True
            out["client_core_test"] = True
        elif p.startswith(("client/i18n/", "shared/")) or p in CORE_SHARED:
            out["client_core_test"] = True

        if not handled_narrow and (
            p.startswith(("pion/ui/packages/", "pion/app/packages/"))
            or p in ("pion/app/pion.toml", "pion/app/pion.lock")
            or (p.startswith(CLIENT_CORE_PREFIXES) and not p.startswith(CORE_TEST_INPUTS))
            or p.startswith(FULLSTACK_PREFIXES)
        ):
            out["fullstack"] = True

        if p in PLUGIN_MANIFESTS:
            out["web_build"] = True

        # (inputs read by cold-start-web.mjs and fetch-web-worker-deps.mjs in pion-app-web-build)
        if p.startswith("web/src/core/") or p in (
            "web/src/app/boot-fetch.ts",
            "package.json",
            "pnpm-lock.yaml",
            "client/collate.ts",
            "client/host-sql.ts",
            "client/i18n/catalog/zh/android-misc.json",
            "client/i18n/catalog/en/android-misc.json",
        ):
            out["web_build"] = True

        if p == ".node-version":
            out["client_core_test"] = True
            out["client_core_contract"] = True
            out["web_build"] = True
        elif p.startswith(CONTRACT_PREFIXES) or p in CONTRACT_EXACT or p in CORE_SHARED:
            out["client_core_contract"] = True

    if event == "pull_request":
        if out["host"] and not any(_is_host_pr_direct(p) for p in paths if p):
            out["host"] = False
        if out["host_win"] and not any(_is_win_specific(p) for p in paths if p):
            out["host_win"] = False
        if out["ui_suites"] and not any(_is_ui_suites_pr_direct(p) for p in paths if p):
            out["ui_suites"] = False
        if out["web_build"] and not any(_is_web_build_pr_direct(p) for p in paths if p):
            out["web_build"] = False
        if out["client_core_contract"] and not any(_is_contract_pr_direct(p) for p in paths if p):
            out["client_core_contract"] = False
        if out["fullstack"] and not any(_is_fullstack_pr_direct(p) for p in paths if p):
            out["fullstack"] = False

    return out


# --- A push to main ---------------------------------------------------------------------------------------------------
# Groups whose jobs can build their tests for main's caches without running them.
BUILD_ONLY_GROUPS = ("ui_smoke", "ui_suites")

WORKFLOW = ".github/workflows/pion-ui.yml"
# (runs looked through for the last that was given its jobs: one a newer push cancelled while it waited never was)
MAIN_RUNS_LOOKED_AT = 5
MAIN_DEADLINE_S = 45.0

PLAN_STEP = "Plan pion-ui jobs from branch diff against origin/main"
# Each group: the job runs GitHub names (each matrix entry its own) that must all have passed for a run to show it
# passed, each with the steps of it the group alone gates (where a job runs for two groups, each group its own steps;
# none does now). Held to pion-ui.yml's `if:`s, matrices and steps by test_ci_plan_pion_ui.py.
GROUP_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "ui_check": {"pion-ui-check": ()},
    "ui_smoke": {"pion-app-sfapp-smoke": ()},
    "ui_suites": {
        "pion-app-sfpages": (),
        "pion-app-pages-test": (),
        "pion-app-ui-motion (1/2)": (),
        "pion-app-ui-motion (2/2)": (),
        "pion-app-pages-motion": (),
        "pion-app-realsize": (),
        "pion-app-replay-flows": (),
    },
    "host": {"pion-app-host-build": ()},
    "host_win": {"pion-app-host-windows": (), "pion-app-host-windows-arm64": ()},
    "client_core_test": {"pion-client-core-test": ()},
    "rules_sched": {"pion-rules-sched": ()},
    "client_core_contract": {"pion-client-core-contract": ()},
    "fullstack": {"pion-app-fullstack": ()},
    "web_build": {"pion-app-web-build": ()},
}


def job_of(run_name: str) -> str:
    """The workflow's job id of a run GitHub names (`pion-app-ui-motion (2/2)`: `pion-app-ui-motion`)."""
    return run_name.split(" (", 1)[0]


_JOB_LINE = re.compile(r"^  ([A-Za-z0-9_-]+):\s*$")
_SPARSE_LINE = re.compile(r"^          (?:INPUT_SPARSE_CHECKOUT|sparse-checkout):\s*(?:&([A-Za-z0-9_-]+)\s+)?\|\s*$")
_SPARSE_ALIAS_LINE = re.compile(r"^          (?:INPUT_SPARSE_CHECKOUT|sparse-checkout):\s*\*([A-Za-z0-9_-]+)\s*$")


@lru_cache(maxsize=8)
def _checkouts_cached(text: str) -> tuple[tuple[str, tuple[str, ...]], ...]:
    out: dict[str, list[str]] = {}
    anchors: dict[str, list[str]] = {}
    job = None
    block = None
    for line in text.split("\n"):
        # (each regex tried only on a line that can match it: main_push reads the whole workflow, every line twice)
        m = _JOB_LINE.match(line) if line[2:3] not in ("", " ") and line.startswith("  ") else None
        if m:
            job, block = m.group(1), None
            continue
        if block is not None:
            if line.startswith("            ") or not line.strip():
                e = line.strip()
                if e and not e.startswith("#"):
                    block.append(e.rstrip("/"))
                continue
            block = None
        if job and (line.startswith("          sparse-checkout:") or line.startswith("          INPUT_SPARSE_CHECKOUT:")):
            sm = _SPARSE_LINE.match(line)
            if sm:
                if job in out:
                    raise ValueError(f"{job}: two sparse checkouts")
                block = out[job] = []
                if sm.group(1):
                    anchors[sm.group(1)] = block
                continue
            am = _SPARSE_ALIAS_LINE.match(line)
            if am and am.group(1) in anchors:
                if job not in out:
                    out[job] = list(anchors[am.group(1)])
    return tuple((k, tuple(v)) for k, v in out.items())


def checkouts(text: str) -> dict[str, list[str]]:
    """Each job's sparse-checkout entries: the `sparse-checkout: |` or `INPUT_SPARSE_CHECKOUT: |` block of its checkout
    step, as written (held to PyYAML's reading of pion-ui.yml by test_ci_plan_pion_ui.py)."""
    return {k: list(v) for k, v in _checkouts_cached(text)}


@cache
def _glob_re(pat: str) -> re.Pattern[str]:
    """Translate a gitignore-style glob (`*` / `?` stay inside a path segment; `**` crosses `/`) to a full-match regex."""
    out: list[str] = ["^"]
    i, n = 0, len(pat)
    while i < n:
        c = pat[i]
        if c == "*":
            if i + 1 < n and pat[i + 1] == "*":
                if i + 2 < n and pat[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif c == "?":
            out.append("[^/]")
            i += 1
        elif c == "[":
            j = i + 1
            if j < n and pat[j] in ("!", "^"):
                j += 1
            if j < n and pat[j] == "]":
                j += 1
            while j < n and pat[j] != "]":
                j += 1
            if j >= n:
                out.append(re.escape(c))
                i += 1
            else:
                body = pat[i + 1 : j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append(f"[{body}]")
                i = j + 1
        else:
            out.append(re.escape(c))
            i += 1
    out.append("$")
    return re.compile("".join(out))


@lru_cache(maxsize=64)
def _compile_sparse(sparse: tuple[str, ...]):
    if any(e.startswith(("/", "!")) for e in sparse):
        rules = []
        for e in reversed(sparse):
            neg = e.startswith("!")
            pat = (e[1:] if neg else e).rstrip("/")
            if not pat:
                continue
            has_glob = any(ch in pat for ch in "*?[")
            if pat.startswith("/"):
                p = pat[1:]
                if has_glob:
                    rules.append(("re", not neg, _glob_re(p)))
                else:
                    rules.append(("eq_or_pfx", not neg, p, p + "/"))
            elif has_glob:
                rules.append(("re_or_base", not neg, _glob_re(pat), pat))
            else:
                rules.append(("eq_or_pfx", not neg, pat, pat + "/"))
        return ("non_cone", tuple(rules))
    exact: set[str] = set()
    ancestors: set[str] = set()
    prefixes: list[str] = []
    for raw in sparse:
        e = raw.rstrip("/")
        exact.add(e)
        prefixes.append(e + "/")
        parts = e.split("/")
        for i in range(len(parts)):
            ancestors.add("/".join(parts[:i]))
    return ("cone", frozenset(exact), frozenset(ancestors), tuple(prefixes))


def visible(path: str, sparse: list[str] | None) -> bool:
    """Whether a sparse checkout of these entries holds the path: cone mode (what is under an entry, plus files beside
    each ancestor directory) or non-cone mode when any entry starts with `/` or `!` (last-match-wins gitignore rules).
    None: a whole checkout."""
    if sparse is None:
        return True
    compiled = _compile_sparse(tuple(sparse))
    if compiled[0] == "non_cone":
        base: str | None = None
        for rule in compiled[1]:
            kind = rule[0]
            if kind == "eq_or_pfx":
                if path == rule[2] or path.startswith(rule[3]):
                    return rule[1]
            elif kind == "re":
                if rule[2].match(path):
                    return rule[1]
            else:
                if base is None:
                    base = path.rsplit("/", 1)[-1]
                if rule[2].match(path) or fnmatch.fnmatchcase(base, rule[3]):
                    return rule[1]
        return False
    d = path.rsplit("/", 1)[0] if "/" in path else ""
    return path in compiled[1] or d in compiled[2] or path.startswith(compiled[3])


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
    """For each group: None where the run's every job of it (each matrix entry, each step of it the group gates)
    shows it passed, else why not. Anything missing is not a pass."""
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    out: dict[str, str | None] = {}
    for g in ALL_KEYS:
        for run, gated in GROUP_RUNS[g].items():
            out[g] = _job_problem(by_name.get(run, []), run, gated)
            if out[g]:
                break
    return out


def _planned_skip(group: str, jobs: list[dict]) -> bool:
    # GitHub skips a matrix before expansion. Require one empty job and no individual entries.
    for name, gated in {job_of(r): steps for r, steps in GROUP_RUNS[group].items()}.items():
        found = [j for j in jobs if job_of(j["name"]) == name]
        if len(found) != 1 or found[0]["name"] != name or found[0].get("status") != "completed":
            return False
        if found[0].get("conclusion") == "skipped" and found[0].get("steps") == []:
            continue
        # Another group can run a shared job: its steps passed and this group's were skipped.
        other = tuple(st for g, runs in GROUP_RUNS.items() if g != group
                      for r, steps in runs.items() if job_of(r) == name for st in steps)
        if not gated or not other or _job_problem(found, name, other, gated):
            return False
    return True


_MAIN_IGNORED_DOC_RE = re.compile(r"(?:^|/)(?:AGENTS|CLAUDE|README)\.md$")
_MAIN_IGNORED_WORKFLOW_RE = re.compile(r"^\.github/workflows/[^/]+\.yml$")
_MAIN_IGNORED_GITHUB_FILES = frozenset({
    ".github/action-archives.sh",
    ".github/actionlint.yaml",
    ".github/dependabot.yml",
    ".github/deploy.sh",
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
})
# Existing root `scripts/*` files visible in cone-mode sparse checkouts that no pion-ui.yml downstream group reads
# (`scripts/git-history.sh` and `scripts/build-ui-pack-seed.sh` are only read by `plan`, which runs unconditionally;
# `scripts/native.ts`, `scripts/with-timeout.sh`, and `scripts/delta.ts` are mapped explicitly above; any new/unknown
# `scripts/*` fails open).
_MAIN_IGNORED_SCRIPT_FILES = frozenset({
    "scripts/acquire-pipeline-natives.sh",
    "scripts/acquire-shell-station.sh",
    "scripts/agents-paths.ts",
    "scripts/beta-deadline-test.sh",
    "scripts/brand-words.allow",
    "scripts/build-sw.mjs",
    "scripts/build-ui-pack-seed.sh",
    "scripts/changelog-put.sh",
    "scripts/changelog.ts",
    "scripts/check-listeners.ts",
    "scripts/check.sh",
    "scripts/ci-needs.py",
    "scripts/ci-time.ts",
    "scripts/ci-timeouts.py",
    "scripts/ci_mq_native_artifact.py",
    "scripts/crash-symbols.ts",
    "scripts/delta-fast.c",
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
    "scripts/gate-rerun-check.hung.json",
    "scripts/gate-rerun-check.mjs",
    "scripts/gate-rerun-check.natives.json",
    "scripts/gate-rerun-check.pion-cas.json",
    "scripts/gate-rerun-check.test.mjs",
    "scripts/gen-pion-i18n.d.mts",
    "scripts/gen-pion-i18n.mjs",
    "scripts/git-history.sh",
    "scripts/git-history.test.mjs",
    "scripts/github-ci-wait-test.sh",
    "scripts/host-sessions-guards.sh",
    "scripts/host-sessions-made-with.sh",
    "scripts/i18n-words.ts",
    "scripts/installers.ts",
    "scripts/l4es-image-put.ts",
    "scripts/l4es-image.sh",
    "scripts/lex.ts",
    "scripts/mac-feeds.sh",
    "scripts/mesh-base.ts",
    "scripts/move-cloud.ts",
    "scripts/mq-cancel-stale.py",
    "scripts/native-download-test.mjs",
    "scripts/native-handoff.mjs",
    "scripts/node-dist.sh",
    "scripts/node-here.sh",
    "scripts/option-digits.py",
    "scripts/pion-app-words.allow",
    "scripts/pion-base-sse.ts",
    "scripts/pion-base-words.json",
    "scripts/pion-base-words.ts",
    "scripts/pion-core-words.allow",
    "scripts/pion-fetch-retry.test.mjs",
    "scripts/pion-station-e2e-gate.mjs",
    "scripts/pion-station-host-words.allow",
    "scripts/pion-station-hygiene.mjs",
    "scripts/pion-station-words.allow",
    "scripts/pion-tui-words.allow",
    "scripts/pion-ui-words.allow",
    "scripts/plan-covers.ts",
    "scripts/plan.sh",
    "scripts/pq-release-guard.ts",
    "scripts/pq-tls-guard.ts",
    "scripts/privacy-page.ts",
    "scripts/promote-web.py",
    "scripts/reader-skips.ts",
    "scripts/release-deltas.ts",
    "scripts/release-drop.ts",
    "scripts/release-included.test.ts",
    "scripts/release-included.ts",
    "scripts/release-prune.ts",
    "scripts/release-put.sh",
    "scripts/release-sign.ts",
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
    "scripts/station-bundle.sh",
    "scripts/station-host-macos-cleanup.sh",
    "scripts/station-shared-table-guard.ts",
    "scripts/station-slice.sh",
    "scripts/station-support-apart.ts",
    "scripts/station-windows-posix-guard.ts",
    "scripts/station-words.allow",
    "scripts/station-words.ts",
    "scripts/test-mq-cancel-stale.py",
    "scripts/test-sleeps.allow.json",
    "scripts/test-sleeps.ts",
    "scripts/test_ci_mq_native_artifact.py",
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
    "scripts/wait-shell.sh",
    "scripts/web-deltas.ts",
    "scripts/web-words.allow",
    "scripts/win-feeds.sh",
    "scripts/windows-checks.ts",
    "scripts/with-timeout-test.sh",
    "scripts/workflow-guards.test.mjs",
})


_MAIN_IGNORED_ACTION_PREFIXES: tuple[str, ...] = (
    ".github/actions/apptools/",
    ".github/actions/disk-mark/",
    ".github/actions/msvc/",
    ".github/actions/natives/",
    ".github/actions/pion-cas/",
    ".github/actions/pion-ui/",
    ".github/actions/setup/",
    ".github/actions/setup-android-release/",
    ".github/actions/setup-mac/",
    ".github/actions/setup-native-linux/",
)

# Cone-mode sparse-checkout sibling directories exposed by `pion-client-core-contract` that no pion-ui.yml job reads
# (`station/src/` is here for the pushes that still change it, though no job checks it out; real consumers such as
# `station/test/fixtures/vault-vectors.json`, `pion/station-host/...`, `web/public/avatars/`, and `cloud/src/` are
# mapped in `plan_paths(..., main=True)` before `_is_main_ignored` is consulted).
_MAIN_IGNORED_PREFIXES: tuple[str, ...] = (
    "station/test/",
    "pion/station-host/",
    "station/src/",
    "web/",
    "cloud/",
)

# Existing non-UI files exposed by cone-mode sparse checkouts that no pion-ui.yml job reads
# (enumerated explicitly so unknown new root, `bin/`, or `client/` files continue to fail open).
_MAIN_IGNORED_EXACT = frozenset({
    ".gitattributes",
    ".gitignore",
    "CONTRIBUTING.md",
    "LICENSE",
    "README.zh-CN.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
    "tsconfig.json",
    "bin/admin-cli.ts",
    "bin/stillfail",
    "bin/stillfail.cmd",
    "client/limits.ts",
    "pion/station/TOOLCHAIN",
    "pion/station-main/hygiene-exceptions.json",
    "station/.gitignore",
    "station/e2e-display.ts",
    "station/package.json",
    "station/pnpm-lock.yaml",
    "station/pnpm-workspace.yaml",
    "station/tsconfig.json",
})


def _is_main_ignored(path: str) -> bool:
    """Paths visible in cone-mode sparse checkouts that no pion-ui.yml job reads."""
    return (
        bool(_MAIN_IGNORED_DOC_RE.search(path))
        or bool(_MAIN_IGNORED_WORKFLOW_RE.match(path))
        or path in _MAIN_IGNORED_GITHUB_FILES
        or path in _MAIN_IGNORED_SCRIPT_FILES
        or path in _MAIN_IGNORED_EXACT
        or path in _APP_SCRIPT_IGNORED
        or path.startswith(_MAIN_IGNORED_ACTION_PREFIXES)
        or path.startswith(_MAIN_IGNORED_PREFIXES)
    )


def _input_changes(paths: list[str], sparse: dict[str, list[str] | None]) -> dict[str, str]:
    """The first changed input for each affected group."""
    for p in paths:
        if p in ALL_TRIGGER_EXACT:
            return {k: f"changed {ascii(p)}" for k in ALL_KEYS}
    groups_of: dict[str, set[str]] = {}
    for g, runs in GROUP_RUNS.items():
        for run in runs:
            groups_of.setdefault(job_of(run), set()).add(g)
    why: dict[str, str] = {}
    for p in paths:
        if not p:
            continue
        mapped = plan_paths([p], main=True)
        for k, v in mapped.items():
            if v and k not in why:
                why[k] = f"changed {ascii(p)}"
        if not any(mapped.values()):
            if _is_main_ignored(p):
                continue
            for job, groups in groups_of.items():
                if visible(p, sparse.get(job)):
                    for k in sorted(groups):
                        if k not in why:
                            why[k] = f"{job}'s checkout holds {ascii(p)}, which no rule maps"
    return why


def plan_main(paths: list[str], sparse: dict[str, list[str] | None],
              evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    """A push to main: what changed since the baseline run, what that run showed passing, and what no rule maps but a
    job's checkout holds (that job's groups run)."""
    return _apply_evidence(_input_changes(paths, sparse), evidence)


def _apply_evidence(changed: dict[str, str], evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    why = changed.copy()
    out = {k: k in why for k in ALL_KEYS}
    for k in ALL_KEYS:
        if not out[k]:
            if evidence.get(k, "no evidence"):
                out[k], why[k] = True, f"not shown passing in the baseline: {evidence.get(k, 'no evidence')}"
            else:
                why[k] = "passed in the baseline, nothing it reads changed"
    return out, why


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


def _gh(api: str, path: str, token: str, deadline: float) -> dict:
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


MAX_SKIP_REUSE_DEPTH = 16
MG_RUNS_LOOKED_AT = 16
# Keep cache-warm lookback aligned with MG_RUNS_LOOKED_AT instead of choose_baseline's 5-run window.
CACHE_WARM_RUNS_LOOKED_AT = 16
ANCESTOR_MG_DEPTH = 12
SCHEDULE_CACHE_MAX_AGE_S = 5 * 86400
# How long main goes at most without a round that runs every test of the client core. A push to main, the queue and a pull
# request run only what differs from a snapshot, so a test that passed once by chance is run again by such a round alone.
FULL_TESTS_MAX_AGE_S = 86400
# Refresh after 30 minutes so source changes do not pile up in one cold rebuild.
SOFT_CACHE_SEED_MAX_AGE_S = 1800
# Maximum age of a prior push:main run trusted to keep main caches warm when the latest baseline failed on an unrelated job.
PRIOR_WARMED_CACHE_MAX_AGE_S = 24 * 3600

# Inputs whose changes rotate main-scoped git/toolchain/CAS caches written by these groups.
# Because `merge_group` runs never save `main`-scoped caches, `push: main` must still execute
# these groups to seed `main` caches instead of skipping them via `merge_group` tree reuse.
_UI_CACHE_PINS = frozenset({
    "pion/ui/pion.lock",
    "pion/app/pion.lock",
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
})
_CLIENT_CORE_CACHE_PINS = frozenset({
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
    "pion/client-core/pion.lock",
    "pion/base/pion.lock",
    "pion/rules/pion.lock",
    "pion/plugin_sdk/pion.lock",
    "pion/plugin_registry/pion.lock",
    "pion/station/pion.lock",
})
MAIN_CACHE_SEED_INPUTS: dict[str, frozenset[str]] = {
    "ui_check": _UI_CACHE_PINS,
    "ui_smoke": _UI_CACHE_PINS,
    "ui_suites": _UI_CACHE_PINS,
    "host": _UI_CACHE_PINS,
    "host_win": _UI_CACHE_PINS,
    "web_build": _UI_CACHE_PINS | {"pion/client-core/pion.lock"},
    "fullstack": _UI_CACHE_PINS | {"pion/fullstack/pion.lock"},
    # rules_sched restores the git checkouts for these locks. Its Zig and QEMU keys are fixed.
    "rules_sched": frozenset({"pion/rules/pion.lock", "pion/sched/pion.lock"}),
    "client_core_test": _CLIENT_CORE_CACHE_PINS,
    "client_core_contract": _CLIENT_CORE_CACHE_PINS,
}

# High-fanout foundational non-test source directories whose edits invalidate most client-core CAS entries and tests.
# Refreshed at once, as MAIN_CACHE_SEED_INPUTS are: until main saves them, every PR and queue run compiles and tests
# them again. Main only builds them (`queue_sha` in `main_push`), and its concurrency group coalesces pushes.
MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS: dict[str, frozenset[str]] = {
    "client_core_test": frozenset({
        "pion/base/packages/base_codec/",
        "pion/base/packages/mesh/",
        "pion/base/packages/net/",
        "pion/base/packages/prop/",
        "pion/base/packages/shell/",
        "pion/base/packages/shell_native/",
        "pion/base/packages/sql/",
        "pion/base/packages/wire/",
        "pion/rules/",
        "pion/station/packages/sqlite_ffi/",
        "pion/client-core/packages/core_bus/",
        "pion/client-core/packages/store/",
        "pion/client-core/packages/protocol/",
    }),
}

# Linux CAS slots restore by prefix. Refresh their source keys at most once per
# SOFT_CACHE_SEED_MAX_AGE_S when a recent main run passed the cache writers.
_UI_CACHE_TREES = frozenset({
    "pion/ui/",
    "pion/app/",
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_sdk/packages/plugin_proto/",
    "pion/plugin_registry/packages/plugin_registry/",
})
_CLIENT_CORE_CACHE_TREES = frozenset({
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_sdk/packages/plugin_proto/",
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/station/packages/sqlite_ffi/",
})
MAIN_SOFT_CACHE_SEED_INPUTS: dict[str, frozenset[str]] = {
    "ui_check": _UI_CACHE_TREES,
    "ui_smoke": _UI_CACHE_TREES,
    "ui_suites": _UI_CACHE_TREES,
    "host": _UI_CACHE_TREES,
    "web_build": _UI_CACHE_TREES,
    "fullstack": _UI_CACHE_TREES | {
        "pion/fullstack/",
        "pion/station/packages/",
        "pion/station-main/packages/station_store/",
        "pion/station-main/packages/station_ops/",
        "pion/station-main/packages/station_common/",
        "pion/station-main/packages/station_sys/",
    },
    "client_core_test": _CLIENT_CORE_CACHE_TREES,
    "client_core_contract": _CLIENT_CORE_CACHE_TREES,
}

# (as `git diff -- <path>` takes them: a directory names every file under it)
_ALL_CACHE_SEED_PATHS = tuple(sorted({
    p.rstrip("/")
    for seed_map in (MAIN_CACHE_SEED_INPUTS, MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS, MAIN_SOFT_CACHE_SEED_INPUTS)
    for ps in seed_map.values()
    for p in ps
}))


# Only the package under test compiles its test sources. Dependencies supply
# production code. Keep these roots in sync with the test commands in pion-ui.yml.
_CACHE_TEST_ROOTS = {
    "ui_check": (
        *(f"pion/app/packages/{pkg}/" for pkg in _UI_CHECK_APP_TEST_PACKAGES),
        *(f"pion/ui/packages/{pkg}/" for pkg in ("sf", "sf_assets_data", "sf_assets_native", "sf_assets_web", "sf_test")),
    ),
    "ui_smoke": ("pion/app/packages/stillfail/", "pion/app/packages/sfstorybook/", "pion/app/packages/sfapp/"),
    "ui_suites": tuple(f"pion/app/packages/{pkg}/" for pkg in (
        "sfapp", "sfpages", "sfapp_pages_test", "sfapp_realsize", "sfreplay_flows",
    )),
    "host": ("pion/app/packages/stillfail_host/",),
    "fullstack": ("pion/fullstack/packages/sffullstack/",),
    "client_core_test": ("pion/client-core/packages/",),
}


def _cache_seed_matches(path: str, seed: str, *, exclude_tests: bool = False) -> bool:
    if seed.endswith("/"):
        if not path.startswith(seed) or path.endswith(".md"):
            return False
        # Workspace scripts and external test fixtures do not enter pionc.
        # Keep package resources, even those with unfamiliar extensions.
        if "/packages/" not in path and (
            path.endswith((".py", ".sh")) or path.startswith("pion/client-core/test/")
            or "/scripts/" in path
        ):
            return False
        if exclude_tests and path.endswith("_test.pion"):
            return False
        return True
    return path == seed

SCHEDULE_WARM_GROUPS = (
    "ui_check",
    "ui_smoke",
    "ui_suites",
    "host",
    "host_win",
    "client_core_test",
    "rules_sched",
    "fullstack",
    "web_build",
)

# Cache-writing jobs per group for `schedule` freshness checks (excludes the main-only cache writer
# client_core_contract and ui_suites' two motion jobs: no warm run runs them, and they save their slots, ui-motion's
# from its 2/2 shard, on the pushes to main that run the group, restoring by prefix in between).
SCHEDULE_CACHE_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "ui_check": GROUP_RUNS["ui_check"],
    "ui_smoke": GROUP_RUNS["ui_smoke"],
    "ui_suites": {
        "pion-app-sfpages": (),
        "pion-app-pages-test": (),
        "pion-app-realsize": (),
        "pion-app-replay-flows": (),
    },
    "host": GROUP_RUNS["host"],
    "host_win": GROUP_RUNS["host_win"],
    "client_core_test": GROUP_RUNS["client_core_test"],
    "rules_sched": GROUP_RUNS["rules_sched"],
    "fullstack": GROUP_RUNS["fullstack"],
    "web_build": GROUP_RUNS["web_build"],
}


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
                    run_number: int) -> tuple[dict | None, list[dict], list[str], dict | None]:
    """Return the baseline, its jobs, cancellations passed over and the preceding push if the pair is unambiguous.
    Only a run cancelled with no job begun (one a newer push replaced while it waited) is passed over: any other
    run is the baseline, whatever it shows (a run that failed as it started shows nothing passed, so all run). A run
    the listing says too little of to tell whether it is one raises (all run), never lets an older one stand."""
    passed: list[str] = []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    for r in cands[:MAIN_RUNS_LOOKED_AT]:
        api_jobs = jobs_of(r["id"])
        if r["conclusion"] == "cancelled" and not any(a.get("steps") or a.get("started_at") for a in api_jobs):
            passed.append(f"run {r['id']}: cancelled before any job began")
            continue
        # Only a clean head without preceding cancellations or run_number ties can reuse earlier passes.
        prior = None
        if (not passed and len(cands) >= 2 and cands[0]["run_number"] > cands[1]["run_number"]
                and (len(cands) == 2 or cands[1]["run_number"] > cands[2]["run_number"])):
            prior = cands[1]
        return r, api_jobs, passed, prior
    return None, [], passed, None


def _prior_push_chain(runs: list[dict], repo: str, run_id: int, run_number: int,
                      base: dict, passed: list[str], limit: int = MAX_SKIP_REUSE_DEPTH) -> list[dict]:
    """Return up to `limit` strictly-ordered preceding main push runs after `base` (empty if any cancellation
    preceded `base` or if `run_number` ties exist)."""
    if passed:
        return []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    if not cands or cands[0]["id"] != base["id"]:
        return []
    chain: list[dict] = []
    prev_num = base["run_number"]
    for idx in range(1, min(len(cands), 1 + limit)):
        cand = cands[idx]
        if cand["run_number"] >= prev_num:
            break
        if idx + 1 < len(cands) and cand["run_number"] == cands[idx + 1]["run_number"]:
            break
        chain.append(cand)
        prev_num = cand["run_number"]
    return chain


def _changes(start: str, end: str) -> list[str]:
    raw = _git("diff", "--no-renames", "--name-only", "-z", start, end)
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


def _plan_job_passed(jobs: list[dict]) -> bool:
    return _job_problem([j for j in jobs if j["name"] == "plan"], "plan", (PLAN_STEP,)) is None


def _plan_passed(jobs: list[dict]) -> bool:
    return (_plan_job_passed(jobs)
            and all(j.get("run_attempt") == 1 and j.get("status") == "completed"
                    and j.get("conclusion") in ("success", "skipped") for j in jobs))


def _reuse_skips(prior_chain: list[dict], base: dict, jobs: list[dict], jobs_of, head: str,
                 changed: dict[str, str], sparse: dict[str, list[str] | None], deadline: float,
                 mg_passed_for_tree=None, *, mg_passed: set[str]) -> dict[str, int]:
    """Walk up to `len(prior_chain)` consecutive clean main pushes behind `base`, checking each segment diff
    independently, and return `{group: passed_run_id}` for groups skipped as planned in `base` (and any intermediate
    clean pushes) that passed in an earlier clean push (or a matching-tree `merge_group` run) with no input changed
    along any segment."""
    if base["conclusion"] != "success" or base.get("run_attempt") != 1:
        return {}
    if not _plan_passed(jobs):
        return {}
    # The same-tree result below decides these groups even if main must refresh a cache.
    pending = {k for k in ALL_KEYS if k not in mg_passed and k not in changed and _planned_skip(k, jobs)}
    if not pending or time.monotonic() >= deadline:
        return {}
    reused: dict[str, int] = {}
    if mg_passed_for_tree is not None:
        base_tree = _git("rev-parse", f"{base['head_sha']}^{{tree}}").decode().strip()
        for k, mg_rid in mg_passed_for_tree(base_tree, pending).items():
            reused[k] = mg_rid
        pending -= set(reused)
    cur = base
    for prev in prior_chain:
        if not pending or time.monotonic() >= deadline:
            break
        if prev["conclusion"] != "success" or prev.get("run_attempt") != 1:
            break
        start, end = str(prev.get("head_sha") or ""), str(cur.get("head_sha") or "")
        if prev["id"] == cur["id"] or not re.fullmatch(r"[0-9a-f]{40}", start) or start in (end, head):
            break
        try:
            _git("merge-base", "--is-ancestor", start, end)
        except subprocess.CalledProcessError as exc:
            if exc.returncode != 1:
                raise
            # GitHub Actions can assign a lower run_number to a newer main commit (end < start < head).
            # Skip such an out-of-order entry on linear main history while keeping fail-open for forks.
            _git("merge-base", "--is-ancestor", end, start)
            _git("merge-base", "--is-ancestor", start, head)
            continue
        # Replay each segment diff separately. HEAD may have restored an input to its original value.
        seg_changed = _input_changes(_changes(start, end), sparse)
        pending -= set(seg_changed)
        if not pending or time.monotonic() >= deadline:
            break
        earlier = jobs_of(prev["id"])
        if time.monotonic() >= deadline or not _plan_passed(earlier):
            break
        ev = group_evidence(earlier)
        still_pending: set[str] = set()
        for k in pending:
            if ev.get(k) is None and _exact_runs(k, earlier):
                reused[k] = prev["id"]
            elif _planned_skip(k, earlier):
                still_pending.add(k)
        if still_pending and mg_passed_for_tree is not None and time.monotonic() < deadline:
            prev_tree = _git("rev-parse", f"{start}^{{tree}}").decode().strip()
            for k, mg_rid in mg_passed_for_tree(prev_tree, still_pending).items():
                reused[k] = mg_rid
            still_pending -= set(reused)
        pending = still_pending
        cur = prev
    return reused


def _exact_runs(group: str, jobs: list[dict]) -> bool:
    # group_evidence checks every expected entry. Reject extra entries or a stray matrix placeholder too.
    runs = GROUP_RUNS[group]
    names = {job_of(run) for run in runs}
    return all(j["name"] in runs for j in jobs if job_of(j["name"]) in names)


def _list_merge_group_runs(api: str, repo: str, token: str, deadline: float, log) -> list[dict]:
    try:
        listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?event=merge_group"
                      f"&status=completed&per_page=25", token, deadline)
    except Exception as e:
        log(f"merge_group lookup skipped ({type(e).__name__}: {e})")
        return []
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("event") == "merge_group" and r.get("status") == "completed"
                and r.get("conclusion") == "success"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or ""))
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    return cands[:MG_RUNS_LOOKED_AT]


def _commit_tree(api: str, repo: str, token: str, deadline: float, sha: str) -> str | None:
    # Queue commits often already exist in main's history. Never fetch missing objects here.
    try:
        return _git("--no-lazy-fetch", "--no-replace-objects", "rev-parse", "--verify", f"{sha}^{{tree}}").decode().strip()
    except (OSError, subprocess.SubprocessError):
        obj = _gh(api, f"/repos/{repo}/git/commits/{sha}", token, deadline)
        return (obj.get("tree") or {}).get("sha")


def _make_mg_matcher(api: str, repo: str, token: str, mg_cands: list[dict], jobs_of, deadline: float, log):
    tree_cache: dict[str, str | None] = {}
    jobs_cache: dict[int, tuple[list[dict], dict[str, str | None]] | None] = {}

    def find_for_tree(target_tree: str) -> tuple[dict | None, list[dict], dict[str, str | None]]:
        for r in mg_cands:
            if time.monotonic() >= deadline:
                break
            mg_sha = r["head_sha"]
            if mg_sha not in tree_cache:
                # A listing can rule out this target, never prove a match. Keep
                # the candidate available for subsequent ancestor lookups.
                commit = r.get("head_commit")
                if isinstance(commit, dict) and commit.get("id") == mg_sha:
                    listed = commit.get("tree_id")
                    if isinstance(listed, str) and re.fullmatch(r"[0-9a-f]{40}", listed) and listed != target_tree:
                        continue
                try:
                    tree_cache[mg_sha] = _commit_tree(api, repo, token, deadline, mg_sha)
                except Exception as e:
                    log(f"merge_group commit {mg_sha[:12]} lookup skipped ({type(e).__name__}: {e})")
                    tree_cache[mg_sha] = None
            if tree_cache[mg_sha] != target_tree:
                continue
            rid = r["id"]
            if rid not in jobs_cache:
                try:
                    mg_jobs = jobs_of(rid)
                    jobs_cache[rid] = (mg_jobs, group_evidence(mg_jobs))
                except Exception as e:
                    log(f"merge_group run {rid} jobs lookup skipped ({type(e).__name__}: {e})")
                    jobs_cache[rid] = None
            cached = jobs_cache[rid]
            if cached is not None:
                return r, cached[0], cached[1]
        return None, [], {}

    def passed_for_tree(target_tree: str, groups: set[str]) -> dict[str, int]:
        mg_run, mg_jobs, mg_ev = find_for_tree(target_tree)
        if mg_run is None:
            return {}
        return {g: mg_run["id"] for g in groups if mg_ev.get(g) is None and _exact_runs(g, mg_jobs)}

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


def _cache_seed_dirty(paths: list[str],
                      seed_map: dict[str, frozenset[str]] = MAIN_CACHE_SEED_INPUTS,
                      *, exclude_tests: bool | None = None) -> dict[str, str]:
    if exclude_tests is None:
        exclude_tests = seed_map in (MAIN_CACHE_SEED_INPUTS, MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS)
    dirty: dict[str, str] = {}
    for p in paths:
        if not p:
            continue
        test_source = seed_map is MAIN_SOFT_CACHE_SEED_INPUTS and p.endswith("_test.pion")
        for g, seed_paths in seed_map.items():
            if test_source and not p.startswith(_CACHE_TEST_ROOTS.get(g, ())):
                continue
            if g not in dirty and any(
                _cache_seed_matches(p, seed, exclude_tests=exclude_tests) for seed in seed_paths
            ):
                dirty[g] = p
    return dirty


def _valid_cache_attempt(run: dict) -> bool:
    attempt = run.get("run_attempt")
    return type(attempt) is int and attempt >= 1


def _cache_paths_since(run: dict, paths_cache: dict[str, list[str] | None]) -> list[str] | None:
    sha = str(run.get("head_sha") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        return None
    if sha not in paths_cache:
        try:
            _git("merge-base", "--is-ancestor", sha, "HEAD")
            paths_cache[sha] = _changes(sha, "HEAD")
        except (OSError, subprocess.SubprocessError):
            paths_cache[sha] = None
    return paths_cache[sha]


def _recently_warmed_on_main(group: str, raw_runs: list[dict], repo: str, run_id: int, run_number: int,
                             jobs_of, paths_cache: dict[str, list[str] | None],
                             now_epoch: float, deadline: float) -> tuple[int, float] | None:
    """Return `(run_id, age_s)` if a recent completed `push: main` run actually executed and passed
    `group`'s cache-writing jobs less than SOFT_CACHE_SEED_MAX_AGE_S ago; else None (fail-open)."""
    try:
        cands = _filter_main_push_runs(raw_runs, repo, run_id, run_number)
    except Exception:
        return None
    for r in cands[:CACHE_WARM_RUNS_LOOKED_AT]:
        if time.monotonic() >= deadline:
            return None
        age = _run_age_seconds(r, now_epoch)
        if age is None or age >= SOFT_CACHE_SEED_MAX_AGE_S:
            break
        if not _valid_cache_attempt(r):
            continue
        try:
            r_jobs = jobs_of(r["id"])
        except Exception:
            return None
        if _cache_group_warmed(group, r_jobs):
            paths = _cache_paths_since(r, paths_cache)
            if paths is None or group in _cache_seed_dirty(paths):
                return None
            return r["id"], age
    return None


def _epoch(ts: object) -> float | None:
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()


def _skip_may_owe_soft_refresh(group: str, skipped: dict, older: list[dict],
                               paths_cache: dict[str, list[str] | None], deadline: float) -> bool:
    """Whether `skipped`, a clean main run that skipped `group` and has no seed input of it changed since, may have
    put off a soft refresh that no later run would see in its own diff. Reads git and the run listing alone.

    A plan puts one off only while the last writer is younger than SOFT_CACHE_SEED_MAX_AGE_S. Where no run newer than
    `r` is behind HEAD on a seed input, a change still unsaved was last written at `r` or before. If `r` ended that
    long before `skipped` began, `skipped` would have run the group, so nothing is owed."""
    if group not in MAIN_SOFT_CACHE_SEED_INPUTS:
        return False
    began = _epoch(skipped.get("created_at"))
    for r in older:
        if time.monotonic() >= deadline:
            return True
        # (updated_at even of a rerun: a later end only looks further back)
        ended = _epoch(r.get("updated_at") or r.get("created_at"))
        if began is not None and ended is not None and began - ended >= SOFT_CACHE_SEED_MAX_AGE_S:
            return False
        paths = _cache_paths_since(r, paths_cache)
        if paths is None or group in _cache_seed_dirty(paths, MAIN_SOFT_CACHE_SEED_INPUTS):
            return True
    return False


def _prior_main_cache_state(
    group: str,
    prior_cands: list[dict],
    jobs_of,
    paths_cache: dict[str, list[str] | None],
    now_epoch: float,
    deadline: float,
) -> tuple[str, int, float, str | None] | None:
    """For a cache-seeding `group` skipped in an unclean baseline, or in a clean one that may owe a soft refresh,
    find the newest earlier completed `push: main` run within `PRIOR_WARMED_CACHE_MAX_AGE_S` that passed the cache
    writers or skipped the group in a clean plan owing no refresh.

    Returns:
      - `("clean", rid, age_s, None)` if no hard, foundational, or soft seed input changed since `rid`
      - `("soft_throttled", rid, age_s, path)` if only a soft seed input changed and `age_s < SOFT_CACHE_SEED_MAX_AGE_S`
      - `("dirty", rid, age_s, path)` if a hard or foundational seed input changed, or a soft seed input changed since
        `rid`, a run past the freshness window (not always the writer)
      - `None` if no matching prior run exists or verification fails/times out (caller fails open).
    """
    for i, r in enumerate(prior_cands[:CACHE_WARM_RUNS_LOOKED_AT]):
        if time.monotonic() >= deadline:
            return None
        age = _run_age_seconds(r, now_epoch)
        if age is None or age > PRIOR_WARMED_CACHE_MAX_AGE_S:
            break
        if not _valid_cache_attempt(r):
            continue
        rid = r["id"]
        if age >= SOFT_CACHE_SEED_MAX_AGE_S:
            # (no newer run saved it, so whoever wrote it last is at least this old: due, without asking who)
            stale = _cache_seed_dirty(_cache_paths_since(r, paths_cache) or [], MAIN_SOFT_CACHE_SEED_INPUTS)
            if group in stale:
                return ("dirty", rid, age, stale[group])
        try:
            jobs = jobs_of(rid)
        except Exception:
            return None
        warmed = _cache_group_warmed(group, jobs)
        if not warmed and not (
            r["conclusion"] == "success" and r.get("run_attempt") == 1
            and _plan_passed(jobs) and _planned_skip(group, jobs)
        ):
            continue
        prior_paths = _cache_paths_since(r, paths_cache)
        if prior_paths is None:
            return None
        for seeds in (MAIN_CACHE_SEED_INPUTS, MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS):
            at_once = _cache_seed_dirty(prior_paths, seeds)
            if group in at_once:
                return ("dirty", rid, age, at_once[group])
        soft = _cache_seed_dirty(prior_paths, MAIN_SOFT_CACHE_SEED_INPUTS)
        # A clean skip proves continuity unless it put a refresh off, and only a writer starts a freshness window.
        if not warmed and (
            group in soft or _skip_may_owe_soft_refresh(group, r, prior_cands[i + 1:], paths_cache, deadline)
        ):
            continue
        if group in soft:
            if age >= SOFT_CACHE_SEED_MAX_AGE_S:
                return ("dirty", rid, age, soft[group])
            return ("soft_throttled", rid, age, soft[group])
        return ("clean", rid, age, None)
    return None


def _recent_cache_seed_paths(limit: int = ANCESTOR_MG_DEPTH) -> list[str] | None:
    """Changed cache-seed paths across the last `limit` first-parent commits, or None if history is unreadable."""
    ancestors = _first_parent_ancestors(limit)
    if not ancestors:
        return None
    oldest = ancestors[-1][0]
    try:
        raw = _git("diff", "--no-renames", "--name-only", "-z", oldest, "HEAD", "--", *_ALL_CACHE_SEED_PATHS)
    except (OSError, subprocess.SubprocessError):
        return None
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


@_github_session()
def main_push(workflow_path: str, log, now_epoch: float | None = None) -> dict[str, bool | str]:
    """Plans this push to main (the environment GitHub gives a job, git at HEAD with main's history), else all."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    all_true = {k: True for k in ALL_KEYS}
    if env.get("GITHUB_RUN_ATTEMPT") != "1":
        log(f"attempt {env.get('GITHUB_RUN_ATTEMPT')!r} of this run: all")
        return all_true
    head, head_tree = _git("rev-parse", "HEAD", "HEAD^{tree}").decode().split()
    if head != env.get("GITHUB_SHA"):
        log(f"HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    with open(workflow_path, encoding="utf-8") as f:
        sparse: dict[str, list[str] | None] = dict(checkouts(f.read()))
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id, run_number = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_NUMBER"])

    # Groups with shared source trees look back through the same completed runs.
    @cache
    def jobs_of(rid: int) -> list[dict]:
        got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            raise ValueError(f"run {rid}: its jobs are not listed whole")
        return jobs

    mg_cands = _list_merge_group_runs(api, repo, token, deadline, log)
    find_mg_for_tree, mg_passed_for_tree = _make_mg_matcher(api, repo, token, mg_cands, jobs_of, deadline, log)
    mg_run, mg_jobs, mg_ev = find_mg_for_tree(head_tree)
    mg_passed: set[str] = set()
    if mg_run is not None:
        log(f"merge_group tree match: run {mg_run['id']} (#{mg_run['run_number']}) at tree {head_tree[:12]}")
        mg_passed = {g for g in ALL_KEYS if mg_ev.get(g) is None and _exact_runs(g, mg_jobs)}
    # (main's baseline is always read, even where merge_group passed every group at this tree: whether a group must
    # still run to save main's caches is told by what changed since the run that last saved them, however many
    # commits back that is, never by a fixed window of commits)

    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&event=push"
                  f"&exclude_pull_requests=true&per_page=30", token, deadline)
    raw_runs = listing.get("workflow_runs") or []
    base, api_jobs, passed, _prior = choose_baseline(raw_runs, jobs_of, repo, run_id, run_number)
    for x in passed:
        log(f"passed over {x}")

    out: dict[str, bool] = {k: True for k in ALL_KEYS}
    why: dict[str, str] = {k: "no earlier run of main given its jobs" for k in ALL_KEYS}
    valid_base = False
    cache_seed_dirty: dict[str, str] = {}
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
            paths = _changes(sha, "HEAD")
            log(f"{len(paths)} files changed since the baseline")
            cache_seed_dirty = {g: f"after {ascii(p)} changed" for g, p in _cache_seed_dirty(paths).items()}
            if base.get("run_attempt") != 1:
                evidence = {k: f"baseline run attempt {base.get('run_attempt')!r}" for k in ALL_KEYS}
            else:
                evidence = group_evidence(api_jobs)
            # (a group the baseline neither passed nor skipped as planned may not have saved main's caches; a skip is
            # taken as planned only where `_reuse_skips` takes it so: a run cancelled after its plan began skips every
            # job after the plan, each as one skipped as planned looks)
            plan_clean = (
                base.get("conclusion") == "success"
                and base.get("run_attempt") == 1
                and _plan_passed(api_jobs)
            )
            # A rerun can write caches. Look behind a skipped group only if the plan job
            # passed. A failed or cancelled writer must still refresh its own group.
            cache_attempt = _valid_cache_attempt(base)
            can_trace_skips = cache_attempt and _plan_job_passed(api_jobs)
            prior_cands: list[dict] | None = None
            prior_paths_cache: dict[str, list[str] | None] = {sha: paths}
            soft_dirty = _cache_seed_dirty(paths, MAIN_SOFT_CACHE_SEED_INPUTS)
            for g in MAIN_CACHE_SEED_INPUTS:
                if g in cache_seed_dirty:
                    continue
                if cache_attempt and _cache_group_warmed(g, api_jobs):
                    continue
                clean_skip = plan_clean and _planned_skip(g, api_jobs)
                # (a soft input changed since the baseline is looked at below, back to the last writer)
                if clean_skip and g in soft_dirty:
                    continue
                if can_trace_skips and _planned_skip(g, api_jobs):
                    if prior_cands is None:
                        try:
                            prior_cands = [
                                r for r in _filter_main_push_runs(raw_runs, repo, run_id, run_number)
                                if r["id"] != base["id"] and r["run_number"] < base["run_number"]
                            ]
                        except Exception:
                            prior_cands = []
                    if clean_skip and not _skip_may_owe_soft_refresh(
                        g, base, prior_cands, prior_paths_cache, deadline,
                    ):
                        continue
                    prior_state = _prior_main_cache_state(
                        g, prior_cands, jobs_of, prior_paths_cache, now, deadline,
                    )
                    if prior_state is not None:
                        kind, prior_rid, prior_age, dirty_path = prior_state
                        if kind == "clean":
                            log(f"{g}: main cache still clean (verified in prior main run {prior_rid} "
                                f"{int(prior_age)}s ago, skipped in baseline run {base['id']})")
                            continue
                        if kind == "soft_throttled":
                            log(f"{g}: soft main cache drift after {ascii(dirty_path)} throttled "
                                f"(warmed in prior main run {prior_rid} {int(prior_age)}s ago < {SOFT_CACHE_SEED_MAX_AGE_S}s)")
                            continue
                        cache_seed_dirty[g] = f"after {ascii(dirty_path)} changed"
                        continue
                    if clean_skip:
                        cache_seed_dirty[g] = f"(baseline run {base['id']} may have put it off, no writer found)"
                        continue
                cache_seed_dirty[g] = f"(baseline run {base['id']} did not finish {g})"
            for g, p in _cache_seed_dirty(paths, MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS).items():
                cache_seed_dirty.setdefault(g, f"after {ascii(p)} changed")
            for g, p in soft_dirty.items():
                if g in cache_seed_dirty:
                    continue
                warmed = (
                    _recently_warmed_on_main(g, raw_runs, repo, run_id, run_number, jobs_of, prior_paths_cache, now, deadline)
                    if mg_cands else None
                )
                if warmed is not None:
                    warmed_rid, warmed_age = warmed
                    log(f"{g}: soft main cache drift after {ascii(p)} throttled "
                        f"(warmed in main run {warmed_rid} {int(warmed_age)}s ago < {SOFT_CACHE_SEED_MAX_AGE_S}s)")
                else:
                    cache_seed_dirty[g] = f"after {ascii(p)} changed"
            prior_chain = _prior_push_chain(raw_runs, repo, run_id, run_number, base, passed)
            changed = _input_changes(paths, sparse)
            out, why = _apply_evidence(changed, evidence)
            if prior_chain or (mg_cands and not passed):
                try:
                    reused = _reuse_skips(
                        prior_chain, base, api_jobs, jobs_of, head, changed, sparse, deadline,
                        mg_passed_for_tree=mg_passed_for_tree if mg_cands else None,
                        # (an earlier pass shows the tests need no run, never that main's cache needs no refresh)
                        mg_passed=mg_passed | set(cache_seed_dirty),
                    )
                    for k, passed_rid in reused.items():
                        out[k] = False
                        why[k] = f"passed in run {passed_rid}, skipped as planned in run {base['id']}, no input changed"
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as e:
                    log(f"cannot verify earlier runs ({e}), using the baseline alone")
    else:
        log("no earlier run of main given its jobs: fallback to all for groups without merge_group evidence")
    if not valid_base:
        if base is None and not raw_runs:
            # (main's first run of this workflow: what its recent commits changed, or every cache where unreadable)
            recent_seed = _recent_cache_seed_paths()
            if recent_seed is None:
                cache_seed_dirty = {g: "(main's history cannot be read)" for g in MAIN_CACHE_SEED_INPUTS}
            else:
                merged_seed = _cache_seed_dirty(recent_seed, MAIN_SOFT_CACHE_SEED_INPUTS)
                merged_seed.update(_cache_seed_dirty(recent_seed, MAIN_FOUNDATIONAL_CACHE_SEED_INPUTS))
                merged_seed.update(_cache_seed_dirty(recent_seed, MAIN_CACHE_SEED_INPUTS))
                cache_seed_dirty = {g: f"after {ascii(p)} changed" for g, p in merged_seed.items()}
        else:
            cache_seed_dirty = {g: "(no verified main baseline)" for g in MAIN_CACHE_SEED_INPUTS}

    head_disqualified: set[str] = set()
    build_only: set[str] = set()
    # The commit whose merge_group run passed client_core_test on the same inputs: its snapshot lets main build only.
    queue_sha: str | None = None
    if mg_run is not None:
        for k in ALL_KEYS:
            if k in mg_passed:
                if k in cache_seed_dirty:
                    out[k] = True
                    why[k] = (
                        f"refresh main cache {cache_seed_dirty[k]}; "
                        f"merge_group does not save main caches"
                    )
                    head_disqualified.add(k)
                    if k in BUILD_ONLY_GROUPS:
                        build_only.add(k)
                    if k == "client_core_test":
                        queue_sha = head
                else:
                    out[k] = False
                    why[k] = f"passed in merge_group run {mg_run['id']} at same tree {head_tree[:12]}"
            elif not _planned_skip(k, mg_jobs):
                out[k] = True
                why[k] = f"merge_group run {mg_run['id']} at same tree did not pass or cleanly skip: {mg_ev.get(k)}"
                head_disqualified.add(k)

    remaining = {k for k in ALL_KEYS if out[k] and k not in head_disqualified}
    if remaining and mg_cands and time.monotonic() < deadline:
        anc_changed_cache: dict[str, dict[str, str]] = {}
        for anc_sha, anc_tree in _first_parent_ancestors(ANCESTOR_MG_DEPTH):
            if not remaining or time.monotonic() >= deadline:
                break
            anc_passed = mg_passed_for_tree(anc_tree, remaining)
            if not anc_passed:
                continue
            if anc_sha not in anc_changed_cache:
                try:
                    anc_changed_cache[anc_sha] = _input_changes(_changes(anc_sha, "HEAD"), sparse)
                except (OSError, subprocess.SubprocessError):
                    break
            anc_changed = anc_changed_cache[anc_sha]
            for k, passed_rid in anc_passed.items():
                if k not in anc_changed:
                    if k in cache_seed_dirty:
                        why[k] = (
                            f"refresh main cache {cache_seed_dirty[k]}; "
                            f"merge_group does not save main caches"
                        )
                        if k == "client_core_test":
                            queue_sha = anc_sha
                        remaining.discard(k)
                        continue
                    out[k] = False
                    why[k] = (
                        f"passed in merge_group run {passed_rid} at ancestor {anc_sha[:8]} "
                        f"(tree {anc_tree[:12]}), no input changed"
                    )
                    remaining.discard(k)

    for k in ALL_KEYS:
        log(f"{k}: {'run' if out[k] else 'skip'} ({why[k]})")
    for k in BUILD_ONLY_GROUPS:
        out[f"{k}_build_only"] = k in build_only
        if k in build_only:
            log(f"{k}: build only, its tests passed in merge_group run {mg_run['id']} at same tree {head_tree[:12]}")
    if queue_sha is not None:
        out["client_core_test_queue_sha"] = queue_sha
        log(f"client_core_test: its tests passed in the merge queue at {queue_sha}, no input changed")
    return out


def _cache_group_warmed(group: str, api_jobs: list[dict], *, schedule: bool = False) -> bool:
    """True iff every cache-writing job (and gated step) for `group` actually executed and passed (never skipped)."""
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    for run, gated in SCHEDULE_CACHE_RUNS.get(group, GROUP_RUNS[group]).items():
        if _job_problem(by_name.get(run, []), run, gated) is not None:
            return False
        # A push can pass without enough time to save new objects. Only the scheduled warmer
        # needs to distinguish that case from a cache hit or a run that compiled nothing.
        if schedule and any(st.get("name") == "CAS save skipped (budget)" and st["conclusion"] != "skipped"
                            for st in by_name[run][0]["steps"]):
            return False
    return True


def _run_age_seconds(run: dict, now_epoch: float) -> float | None:
    # A late rerun updates updated_at even for jobs that ran only on the first attempt.
    ts = run.get("created_at")
    if run.get("run_attempt") == 1:
        ts = run.get("updated_at") or ts
    at = _epoch(ts)
    return None if at is None else max(0.0, now_epoch - at)


def _is_main_run(r: dict, repo: str, run_id: int, events: tuple[str, ...]) -> bool:
    """A finished first run of this workflow on main, of one of `events`, that is not this one."""
    return (r.get("id") != run_id
            and r.get("event") in events
            and r.get("head_branch") == "main"
            and r.get("status") == "completed"
            and r.get("run_attempt") == 1
            and str(r.get("path") or "").split("@")[0] == WORKFLOW
            and (r.get("head_repository") or {}).get("full_name") == repo
            and bool(re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or "")))
            and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int))


def _tested_whole(list_runs, get_jobs, now_epoch: float) -> int | None:
    """The run that ran every test of the client core on main within `FULL_TESTS_MAX_AGE_S` and passed, if any. Only
    `schedule` and `workflow_dispatch` run them all: a push may run none (`--no-run`) and pass."""
    for r in sorted((r for event in ("schedule", "workflow_dispatch") for r in list_runs(event)),
                    key=lambda r: r["run_number"], reverse=True):
        # (from when it was made: what landed since is not in it)
        age = _run_age_seconds({"created_at": r.get("created_at")}, now_epoch)
        if age is not None and age <= FULL_TESTS_MAX_AGE_S and all(
                _job_problem([j for j in get_jobs(r["id"]) if j.get("name") == name], name, gated) is None
                for name, gated in GROUP_RUNS["client_core_test"].items()):
            return r["id"]
    return None


def schedule_plan(workflow_path: str, log, now_epoch: float | None = None) -> dict[str, bool]:
    """Per-group cache freshness check on `schedule`:
    - `client_core_contract` writes only on main and is always `False` on `schedule`.
    - For each cache-writing group `g`, find the newest completed attempt-1 `push`/`schedule` run on `main`
      within 5 days that actually executed and passed `g`'s cache-writing jobs (never counting `skipped`).
      If found and `g` has no changed inputs between that run's `head_sha` and `HEAD`, skip `g`; else warm `g`.
    - `client_core_test` runs whatever its cache where no run within a day ran all its tests (`_tested_whole`)."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    warm_all = {k: (k in SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"schedule: HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: warm all")
        return warm_all
    with open(workflow_path, encoding="utf-8") as f:
        sparse: dict[str, list[str] | None] = dict(checkouts(f.read()))
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id = int(env["GITHUB_RUN_ID"])
    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&per_page=100", token, deadline)
    cands = [r for r in listing.get("workflow_runs") or [] if _is_main_run(r, repo, run_id, ("push", "schedule"))]
    cands.sort(key=lambda r: r["run_number"], reverse=True)

    jobs_cache: dict[int, list[dict]] = {}
    diff_cache: dict[str, dict[str, str]] = {}

    def get_jobs(rid: int) -> list[dict]:
        if rid not in jobs_cache:
            got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
            jobs = got.get("jobs")
            if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
                raise ValueError(f"run {rid}: its jobs are not listed whole")
            jobs_cache[rid] = jobs
        return jobs_cache[rid]

    def get_changed(r_sha: str) -> dict[str, str] | None:
        if r_sha == head:
            return {}
        if r_sha not in diff_cache:
            try:
                _git("merge-base", "--is-ancestor", r_sha, "HEAD")
                diff_cache[r_sha] = _input_changes(_changes(r_sha, "HEAD"), sparse)
            except subprocess.CalledProcessError:
                return None
        return diff_cache[r_sha]

    out = {k: False for k in ALL_KEYS}
    for g in SCHEDULE_WARM_GROUPS:
        warm_needed = True
        reason = "no fresh passing cache-writing run within 5 days"
        for r in cands:
            if time.monotonic() >= deadline:
                reason = "planning deadline reached"
                break
            age = _run_age_seconds(r, now)
            if age is None or age > SCHEDULE_CACHE_MAX_AGE_S:
                break
            try:
                r_jobs = get_jobs(r["id"])
            except Exception as e:
                reason = f"run {r['id']} jobs unavailable ({e})"
                break
            if not _cache_group_warmed(g, r_jobs, schedule=True):
                continue
            changed = get_changed(r["head_sha"])
            if changed is None:
                reason = f"warmed in run {r['id']} at non-ancestor {r['head_sha'][:12]}"
                break
            if g in changed:
                reason = f"warmed in run {r['id']} ({r['head_sha'][:12]}), but {changed[g]}"
                break
            warm_needed = False
            reason = f"fresh cache from {r['event']} run {r['id']} ({int(age // 3600)}h ago), no input changed"
            break
        if g == "client_core_test" and not warm_needed:
            # (asked for by event: a day of main has more runs than one page lists)
            def list_runs(event: str) -> list[dict]:
                got = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&event={event}&per_page=20", token, deadline)
                return [r for r in got["workflow_runs"] if _is_main_run(r, repo, run_id, (event,))]

            try:
                whole = _tested_whole(list_runs, get_jobs, now)
                why = f"no run within {FULL_TESTS_MAX_AGE_S // 3600}h ran every test and passed"
            except Exception as e:
                whole, why = None, f"cannot tell when every test last ran ({type(e).__name__}: {e})"
            if whole is None:
                warm_needed, reason = True, why
            else:
                reason += f"; every test passed in run {whole}"
        out[g] = warm_needed
        log(f"schedule {g}: {'warm' if warm_needed else 'skip'} ({reason})")
    log("schedule client_core_contract: skip (main-only cache writer)")
    return out


WIN_CAS_REF = "refs/heads/main"
WIN_CAS_PER_PAGE = 100
WIN_CAS_MAX_PAGES = 10


def win_cas_key_base(arch: str, pion_sha: str, lock_hash: str) -> str:
    return f"pion-ui-cas-host-win-{arch}-v2-{pion_sha}-{lock_hash}-"


def has_warm_win_cas_entry(entries: list[dict], base: str, ref: str = WIN_CAS_REF) -> bool:
    """Return True iff any cache entry on `ref` has `key == base + <lowercase hex src_hash>`."""
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("ref") != ref:
            continue
        key = entry.get("key")
        if not isinstance(key, str) or not key.startswith(base):
            continue
        suffix = key[len(base):]
        if re.fullmatch(r"[0-9a-f]+", suffix):
            return True
    return False


def _default_gh_api(path: str) -> tuple[int, str, str]:
    proc = subprocess.run(
        ["gh", "api", path],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def probe_win_cold_cas(
    repo: str,
    pion_sha: str,
    lock_hash: str,
    *,
    event_name: str,
    host_win: str,
    run_gh_api=_default_gh_api,
    warn=None,
    log=None,
) -> dict[str, bool]:
    """Probe main's Windows host CAS caches over REST (OS-independent).

    Returns `cold_win_x64_pin` / `cold_win_arm64_pin`. Fails open to `False`
    on non-`merge_group`, disabled `host_win`, invalid inputs, or API errors
    so transient failures never launch extra Windows VMs.
    """
    warn_fn = warn or (lambda msg: print(f"::warning::{msg}", flush=True))
    log_fn = log or (lambda msg: print(msg, flush=True))
    out = {"cold_win_x64_pin": False, "cold_win_arm64_pin": False}
    if event_name != "merge_group" or host_win != "true":
        log_fn(f"Windows CAS probe: skipped (host_win={host_win or 'false'}, event={event_name or 'unknown'})")
        return out
    if not repo or not re.fullmatch(r"[0-9a-f]{40}", pion_sha) or not re.fullmatch(r"[0-9a-f]+", lock_hash):
        warn_fn(
            "Windows CAS probe: invalid inputs; failing open to cold_win_*_pin=false "
            f"(repo={repo!r}, pion_sha={pion_sha!r}, lock_hash={lock_hash!r})"
        )
        return out
    for arch in ("x64", "arm64"):
        out_key = f"cold_win_{arch}_pin"
        base = win_cas_key_base(arch, pion_sha, lock_hash)
        seen = 0
        cold = True
        for page in range(1, WIN_CAS_MAX_PAGES + 1):
            path = f"repos/{repo}/actions/caches?key={base}&ref={WIN_CAS_REF}&per_page={WIN_CAS_PER_PAGE}&page={page}"
            try:
                rc, stdout, stderr = run_gh_api(path)
            except Exception as exc:
                warn_fn(f"Windows {arch} CAS probe failed ({type(exc).__name__}: {exc}); failing open to {out_key}=false")
                cold = False
                break
            if rc != 0:
                detail = (stderr or stdout).strip().splitlines()
                summary = detail[0] if detail else f"exit {rc}"
                warn_fn(f"Windows {arch} CAS probe gh api failed ({summary}); failing open to {out_key}=false")
                cold = False
                break
            try:
                payload = json.loads(stdout)
            except Exception as exc:
                warn_fn(f"Windows {arch} CAS probe returned invalid JSON ({type(exc).__name__}: {exc}); failing open to {out_key}=false")
                cold = False
                break
            entries = payload.get("actions_caches") if isinstance(payload, dict) else None
            if not isinstance(entries, list):
                warn_fn(f"Windows {arch} CAS probe response missing actions_caches list; failing open to {out_key}=false")
                cold = False
                break
            if has_warm_win_cas_entry(entries, base, WIN_CAS_REF):
                log_fn(f"Windows {arch} CAS probe: warm pin (found complete hex cache on {WIN_CAS_REF} for {base})")
                cold = False
                break
            seen += len(entries)
            total = payload.get("total_count")
            if not entries or len(entries) < WIN_CAS_PER_PAGE or (isinstance(total, int) and not isinstance(total, bool) and seen >= total):
                log_fn(f"Windows {arch} CAS probe: cold pin (no complete hex cache on {WIN_CAS_REF} for {base}; checked {seen} entries)")
                break
            if page == WIN_CAS_MAX_PAGES:
                warn_fn(f"Windows {arch} CAS probe hit {WIN_CAS_MAX_PAGES}-page cap ({seen} entries, total={total!r}); failing open to {out_key}=false")
                cold = False
        out[out_key] = cold
    return out


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="Enable all jobs (fail-open / main / dispatch / call)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin (git diff --no-renames --name-only -z)")
    ap.add_argument("--main", action="store_true", help="Plan a push to main against merge_group tree evidence and main baseline")
    ap.add_argument("--schedule", action="store_true", help="Per-group 5-day cache freshness check (excludes motion and contract jobs)")
    ap.add_argument("--shadow", action="store_true", help="With --main: log the plan, run everything")
    ap.add_argument("--probe-win-cas", action="store_true", help="Probe main's Windows host CAS caches for merge_group")
    ap.add_argument("--github-output", default=None, help="File path to append key=value outputs to (defaults to stdout)")
    ap.add_argument("--event", choices=("pull_request", "merge_group", "push"), default=None,
                    help="GitHub event for tiering (pull_request defers heavy host/host_win/web_build/ui_suites/client_core_contract/fullstack unless directly touched)")
    ap.add_argument("--workflow", default=WORKFLOW)
    args = ap.parse_args(argv)

    if args.probe_win_cas:
        res = probe_win_cold_cas(
            os.environ.get("GITHUB_REPOSITORY", ""),
            os.environ.get("PION_SHA", ""),
            os.environ.get("LOCK_HASH", ""),
            event_name=os.environ.get("GITHUB_EVENT_NAME", ""),
            host_win=os.environ.get("HOST_WIN", ""),
        )
        lines = "".join(f"{k}={'true' if v else 'false'}\n" for k, v in res.items())
        if args.github_output:
            with open(args.github_output, "a", encoding="utf-8") as fh:
                fh.write(lines)
        else:
            sys.stdout.write(lines)
        return 0

    if args.schedule:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = schedule_plan(args.workflow, log)
        except Exception as e:
            log(f"schedule plan failed ({type(e).__name__}: {e}): warm all")
            res = {k: (k in SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
        for k in ALL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    if args.main:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = main_push(args.workflow, log)
        except Exception as e:  # (nothing it could not read may skip a check: everything runs)
            log(f"main plan failed ({type(e).__name__}: {e}): all")
            res = {k: True for k in ALL_KEYS}
        if args.shadow:
            log("shadow: " + " ".join(f"{k}={'true' if res[k] else 'false'}" for k in ALL_KEYS) + "; running all")
            res = {k: True for k in ALL_KEYS}
        for k, v in res.items():
            print(f"{k}={v if isinstance(v, str) else 'true' if v else 'false'}")
        return 0

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all, event=args.event)
    for k in ALL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    if args.event == "pull_request":
        # The queue's own ui_suites, for pion-app-realsize alone: its tables hold what each page reads, makes and binds,
        # so nearly any change to a page can turn it red, and one found in the queue takes the pull request out of it.
        due = plan_paths(paths, force_all=args.all, event="merge_group")["ui_suites"]
        print(f"ui_realsize={'true' if due else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
