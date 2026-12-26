#!/usr/bin/env python3
# Every job of every workflow (.github/workflows/*.yml) that runs on a runner says how long it may take, and that is 5
# minutes at most (2026-10-31, as asked: the aim is 3; 10 since 2026-10-22). Pion workflows in PION_WORKFLOWS are
# capped at PION_LIMIT = 3 minutes AND capped on total declared runner slots in MAX_PION_WORKFLOW_SLOTS (with dynamic
# matrices bounded in DYNAMIC_SLOTS) so teams stay under 3 minutes by speeding up builds/tests rather than splitting
# more VMs that saturate org runner queues.
#
# A job stuck on something (a flow waiting on what never comes, a simulator, a lock) fails within 5 minutes instead of
# holding its PR for 10, or for GitHub's default of 6 hours. A job that needs longer is to be made faster, not given
# longer (2026-10-22: an iOS job hung 25 minutes on a PR). Only those in LONGER may exceed 5, up to their listed limits:
# runs of the day's or by hand, which hold no push back, and two not yet made faster. A job whose own runs differ says
# `${{ github.event_name == 'push' && A || B }}`: A for a push (5 at most), B for the others (its LONGER); or
# `== 'schedule'` the same for main's half-hourly beta run (pipeline.yml), or `!= 'schedule'`: A for all but the
# day's run (a push's, the merge queue's). A job that calls a workflow (`uses:`) is
# that workflow's jobs, checked there. Prints each violation and fails.
from __future__ import annotations
import glob, os, re, sys, tempfile

LIMIT = 5
PION_LIMIT = 3
PION_WORKFLOWS = frozenset({
    "pion-station.yml",
    "pion-station-main.yml",
    "pion-ui.yml",
    "pion-updater.yml",
    "pion-launcher.yml",
    "pion-runner.yml",
    "pion-tui.yml",
    "pion-plugin-sdk.yml",
    "pion-plugin-registry.yml",
    "pion-wasm-vm.yml",
})
# Explicit upper bound for every dynamic matrix (`fromJSON(...)`) inside PION_WORKFLOWS.
# Any dynamic matrix job in a Pion workflow not listed here fails CI so slot caps cannot be bypassed.
DYNAMIC_SLOTS = {
    ("pion-station-main.yml", "station-host-portable"): 2,  # linux-x64, linux-arm64
}
# Hard ceiling on total runner slots (static jobs + static matrix entries + DYNAMIC_SLOTS bounds) per Pion workflow.
# Numbers may only fall: optimize or consolidate within 3 minutes instead of splitting more VMs.
MAX_PION_WORKFLOW_SLOTS = {
    "pion-plugin-registry.yml": 1,
    "pion-plugin-sdk.yml": 1,
    "pion-tui.yml": 1,
    "pion-wasm-vm.yml": 1,
    "pion-updater.yml": 3,
    "pion-launcher.yml": 4,
    "pion-runner.yml": 4,
    "pion-station.yml": 5,        # 5 static (incl. pion-station-gate for merge_group/Ruleset)
    "pion-station-main.yml": 21,  # 19 static (incl. station-host-linux-bin single host builder + pion-station-main-gate + temporary cutover gate station-host-rows-parity; drop back to 20 when that gate goes) + 2 dynamic (station-host-portable)
    "pion-ui.yml": 23,            # 15 Linux work (ui-motion 4->3->2, +pion-rules-sched) + 1 conditional pion-ui-cold-cas prewarm + 1 conditional merge_group pion-client-core-cold-cas prewarm + 2 conditional merge_group Windows cold-cas prewarms (skipped on warm runs) + 1 plan + 2 Windows + 1 gate
}
# (workflow, job): minutes. prebuild's Windows shell (cold builds around
# 540 s, repeatedly cancelled at 10 minutes across three branches on 2026-11-20; 15 minutes approved by the user), and
# TestFlight's release (330-550 s), still to be made faster; the stable Windows app's, from a later commit's cached build
# when the day before's main has none (2026-11-11: 3m44s, monoid's pack after it) and
# its Android app's with monoid's after it (2026-11-11: cut at 5); the stable station's three platforms, built and signed
# on a shared Mac (2026-11-13: cut at 5 twice on mini1-2, 3m48s on mini1-3); the stable Mac app's, its build and notary with no warm build
# (2026-11-12: 4m59s; 2026-11-13: cut at 5); the side run's parts, one at a time; the iOS app's of
# a run by hand or the day's, the Linux packages' too, and the Mac and Windows apps' builds of a run by hand, compiling
# what main's store has none of whole (2026-11-13: cut at 5 after the MoonBit app moved), and Windows on ARM64's app as the x64
# one's (its builds of a run by hand, its beta's and stable's: a store of its own, with none of its units at first); and
# the SOC 2 CodeQL and Secret Scan jobs (security-checks.yml, daily or by hand: CodeQL 9m57s measured, Secret Scan
# full-history audits ~5m+ measured on 3.20 GB / 1.06M chunks; 15 for margin)
LONGER = {
    ("preview.yml", "windows"): 10,
    ("preview.yml", "windows-arm64"): 10,
    ("preview.yml", "ios"): 10,
    ("pipeline.yml", "desktop-build"): 10,
    ("pipeline.yml", "desktop-win"): 10,
    ("pipeline.yml", "desktop-win-arm64"): 10,
    ("preview.yml", "linux"): 10,
    ("prebuild.yml", "build"): 15,
    # Background cache warmer (daily schedule, manual dispatch, and main lockfile/toolchain pushes; blocks no PR/merge).
    ("native-cargo-cache.yml", "warm-shell-apple"): 15,
    # SOC 2 CodeQL scan of the shipped TypeScript (daily schedule and manual dispatch only; blocks no PR or push):
    # 9m57s measured, 5 minutes' margin.
    ("security-checks.yml", "codeql"): 15,
    # SOC 2 TruffleHog secret scan (daily schedule and manual dispatch only; blocks no PR or push): daily runs scan
    # incrementally via --since-commit (~1m), while full-history audits (first run, version bump, manual full_history,
    # or fail-closed fallback) scan the full history (~5m+ measured) and need 15 minutes' margin.
    ("security-checks.yml", "secret-scan"): 15,
    # Cold pionc build fallback on cache miss (~3m cold; ~1m40s warm measured on #12094).
    ("rules.yml", "built"): 10,
    ("rules.yml", "tools"): 10,
    ("prebuild.yml", "again"): 10,
    ("testflight.yml", "release"): 10,
    ("side.yml", "side"): 10,
    # The scale gate at ten times (daily schedule and manual dispatch only; blocks no PR or push).
    ("scale-daily.yml", "daily"): 10,
    ("stable.yml", "desktop-win"): 10,
    ("stable.yml", "desktop-win-arm64"): 10,
    ("stable.yml", "android"): 10,
    ("stable.yml", "desktop-build"): 10,
    ("stable.yml", "desktop"): 10,
    # Best-effort darwin-arm64 station-pion symbol map backfill when pipeline_run lacks one (manual release only;
    # continue-on-error, outside station.needs).
    ("stable.yml", "station-pion-symmap-mac"): 10,
    # Two serial packWeb q11 runs (still.fail + monoid) on a cache miss plus upload retries (daily/manual release only).
    ("stable.yml", "web"): 8,
    # main's beta station waiting on the natives pipeline.yml and main-natives-linux.yml publish (half-hourly on main; blocks
    # no PR or merge): a cold publisher takes its whole 5 minutes plus the upload, so 5 cut the wait short (2026-12-13:
    # runs 49138085322, 49138992842). It ends at once once published, and within 30 s once no publisher is active.
    ("beta-station.yml", "wait-natives"): 12,
    # main's beta station Linux/Windows pack overlaps wait-natives.sh (half-hourly on main; blocks no PR or merge), so it
    # absorbs the same cold-publisher wait window while failing fast once no publisher remains.
    ("beta-station.yml", "station-other"): 12,
    # The station's L4ES image (main's, path-filtered, after the merge): a ~1 GB image downloaded, repacked and put.
    ("monoid-station-image.yml", "image"): 20,
    # Manual workflow_dispatch building org WASM once and deploying api/admin/org serially across up to two clouds.
    ("deploy-enterprise.yml", "deploy"): 20,
    # Manual workflow_dispatch deploy waits up to ~5m for link.monoid.build Custom Domain DNS/SSL readiness after deploy.
    ("deploy-link.yml", "deploy"): 10,
    # Manual workflow_dispatch deploy waits up to ~5m for the certificate of monoid.link the first time.
    ("deploy-link-web.yml", "deploy"): 10,
    # Manual workflow_dispatch PITR drill deploys a disposable Worker, runs real bookmark restore, and deletes it.
    ("pitr-drill-link.yml", "drill"): 10,
    # Manual workflow_dispatch signing the monoid-link command line waits for the verdict of Apple's notary.
    ("release-link-cli.yml", "sign"): 10,
    # Manual workflow_dispatch streams bounded 30-600s fault-only tail lines for monoid-link-server.
    ("tail-link-faults.yml", "tail"): 15,
    # Only the 4-hourly schedule gets 5 minutes. After a dependency change, building both motion variants
    # can leave less than the 25 seconds needed to save the new objects on a 3-minute push.
    ("pion-ui.yml", "pion-ui-check"): 5,
    ("pion-ui.yml", "pion-app-replay-flows"): 5,
    ("pion-ui.yml", "pion-app-sfpages"): 5,
}


def _strip_yaml_comment(s: str) -> str:
    """Strip an unquoted YAML `# ...` comment (at start or after whitespace)."""
    quote = None
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if quote:
            if quote == '"' and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if quote == "'" and ch == "'" and i + 1 < n and s[i + 1] == "'":
                i += 2
                continue
            if ch == quote:
                quote = None
        else:
            if ch in ('"', "'"):
                quote = ch
            elif ch == "#" and (i == 0 or s[i - 1].isspace()):
                return s[:i].rstrip()
        i += 1
    return s.rstrip()


def _flow_delimiters_balanced(s: str) -> bool:
    """Return True once all flow `{}` / `[]` delimiters outside quotes are closed."""
    depth = 0
    quote = None
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if quote:
            if quote == '"' and ch == "\\" and i + 1 < n:
                i += 2
                continue
            if quote == "'" and ch == "'" and i + 1 < n and s[i + 1] == "'":
                i += 2
                continue
            if ch == quote:
                quote = None
        else:
            if ch in ('"', "'"):
                quote = ch
            elif ch in ("{", "["):
                depth += 1
            elif ch in ("}", "]"):
                depth -= 1
                if depth < 0:
                    return False
        i += 1
    return depth == 0 and quote is None


def _parse_flow_yaml(text: str):
    """Parse a YAML flow value (`{...}`, `[...]`, quoted/bare scalar) using stdlib only."""
    n = len(text)
    pos = 0

    def skip_ws() -> None:
        nonlocal pos
        while pos < n and text[pos] in " \t\r\n":
            pos += 1

    def parse_str(q: str) -> str:
        nonlocal pos
        pos += 1
        out: list[str] = []
        while pos < n:
            ch = text[pos]
            if q == '"' and ch == "\\" and pos + 1 < n:
                out.append(text[pos + 1])
                pos += 2
                continue
            if q == "'" and ch == "'" and pos + 1 < n and text[pos + 1] == "'":
                out.append("'")
                pos += 2
                continue
            if ch == q:
                pos += 1
                return "".join(out)
            out.append(ch)
            pos += 1
        raise ValueError("unterminated quoted string")

    def parse_scalar(stop: str) -> str:
        nonlocal pos
        start = pos
        while pos < n and text[pos] not in stop:
            pos += 1
        val = text[start:pos].strip()
        if not val:
            raise ValueError("empty scalar")
        return val

    def parse_val(stop: str = ",]}"):
        nonlocal pos
        skip_ws()
        if pos >= n:
            raise ValueError("unexpected end of flow YAML")
        ch = text[pos]
        if ch == "[":
            pos += 1
            items = []
            while True:
                skip_ws()
                if pos >= n:
                    raise ValueError("unterminated '['")
                if text[pos] == "]":
                    pos += 1
                    return items
                items.append(parse_val(",]"))
                skip_ws()
                if pos < n and text[pos] == ",":
                    pos += 1
                    continue
                if pos < n and text[pos] == "]":
                    pos += 1
                    return items
                raise ValueError(f"expected ',' or ']' at {pos}")
        if ch == "{":
            pos += 1
            obj = {}
            while True:
                skip_ws()
                if pos >= n:
                    raise ValueError("unterminated '{'")
                if text[pos] == "}":
                    pos += 1
                    return obj
                key = parse_str(text[pos]) if text[pos] in ('"', "'") else parse_scalar(":,}")
                skip_ws()
                if pos >= n or text[pos] != ":":
                    raise ValueError(f"expected ':' after key {key!r}")
                pos += 1
                obj[key] = parse_val(",}")
                skip_ws()
                if pos < n and text[pos] == ",":
                    pos += 1
                    continue
                if pos < n and text[pos] == "}":
                    pos += 1
                    return obj
                raise ValueError(f"expected ',' or '}}' at {pos}")
        if ch in ('"', "'"):
            return parse_str(ch)
        return parse_scalar(stop)

    result = parse_val()
    skip_ws()
    if pos != n:
        raise ValueError(f"trailing flow YAML at {pos}")
    return result


def _count_matrix_counts(base_axes: dict[str, int], include_count: int) -> int:
    product = 1
    has_base = False
    for cnt in base_axes.values():
        if cnt > 0:
            product *= cnt
            has_base = True
    if has_base:
        return product + include_count
    if include_count > 0:
        return include_count
    return 1


def job_declared_slots(lines: list[str]) -> tuple[int, bool, str | None]:
    """Return `(slots, has_dynamic_matrix, parse_error)` for a single job block (1 if no static matrix)."""
    in_strategy = False
    in_matrix = False
    has_dynamic = False
    strategy_child_indent = None
    axis_indent = None
    cur_axis = None
    item_indent = None
    flow_target = None  # ("matrix" | axis_name, buffer)
    base_axes: dict[str, int] = {}
    include_count = 0

    def finish_flow(kind: str, buf: str) -> str | None:
        nonlocal has_dynamic, include_count
        if "${{" in buf:
            has_dynamic = True
            return None
        try:
            parsed = _parse_flow_yaml(buf)
        except ValueError as exc:
            return f"unparseable flow YAML in matrix ({exc})"
        if kind == "matrix":
            if not isinstance(parsed, dict):
                return "flow matrix must be a mapping"
            for k, v in parsed.items():
                if k == "exclude":
                    continue
                if not isinstance(v, list):
                    return f"flow matrix axis {k!r} must be a list"
                if k == "include":
                    include_count += len(v)
                elif v:
                    base_axes[k] = len(v)
            return None
        if not isinstance(parsed, list):
            return f"flow matrix axis {kind!r} must be a list"
        if kind == "include":
            include_count += len(parsed)
        elif parsed:
            base_axes[kind] = len(parsed)
        return None

    for raw in lines:
        stripped = _strip_yaml_comment(raw).strip()
        if not stripped:
            continue
        indent = len(raw) - len(raw.lstrip(" "))

        if flow_target is not None:
            kind, buf = flow_target
            buf = buf + " " + stripped
            if _flow_delimiters_balanced(buf):
                flow_target = None
                err = finish_flow(kind, buf)
                if err:
                    return 1, has_dynamic, err
            else:
                flow_target = (kind, buf)
            continue

        if indent <= 4:
            if stripped.startswith("strategy:") and stripped != "strategy:":
                return 1, has_dynamic, f"unsupported strategy syntax: {stripped!r}"
            in_strategy = stripped == "strategy:"
            in_matrix = False
            strategy_child_indent = None
            cur_axis = None
            axis_indent = None
            item_indent = None
            continue
        if not in_strategy:
            continue
        if strategy_child_indent is None:
            strategy_child_indent = indent
        if indent <= strategy_child_indent:
            if stripped.startswith("matrix:"):
                rest = stripped[len("matrix:"):].strip()
                if not rest:
                    in_matrix = True
                elif "${{" in rest:
                    has_dynamic = True
                    in_matrix = False
                elif rest in ("|", ">", "|-", ">-", "|+", ">+"):
                    # Multi-line block scalar expression under `matrix:`.
                    in_matrix = True
                elif rest.startswith("{"):
                    in_matrix = False
                    if _flow_delimiters_balanced(rest):
                        err = finish_flow("matrix", rest)
                        if err:
                            return 1, has_dynamic, err
                    else:
                        flow_target = ("matrix", rest)
                else:
                    return 1, has_dynamic, f"unsupported matrix syntax: {rest!r}"
            else:
                in_matrix = False
            cur_axis = None
            axis_indent = None
            item_indent = None
            continue
        if not in_matrix:
            continue
        if "${{" in stripped:
            has_dynamic = True
            continue
        if axis_indent is None:
            axis_indent = indent
        if cur_axis is not None and indent >= axis_indent and (stripped == "-" or stripped.startswith("- ")):
            if item_indent is None:
                item_indent = indent
            if indent == item_indent:
                if cur_axis == "include":
                    include_count += 1
                else:
                    base_axes[cur_axis] = base_axes.get(cur_axis, 0) + 1
            continue
        if indent == axis_indent:
            cur_axis = None
            item_indent = None
            m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", stripped)
            if not m:
                return 1, has_dynamic, f"unsupported matrix entry: {stripped!r}"
            key, val = m.group(1), m.group(2).strip()
            if key == "exclude":
                continue
            if val.startswith("["):
                if _flow_delimiters_balanced(val):
                    err = finish_flow(key, val)
                    if err:
                        return 1, has_dynamic, err
                else:
                    flow_target = (key, val)
            elif not val or val in ("|", ">", "|-", ">-", "|+", ">+"):
                cur_axis = key
                if key != "include":
                    base_axes.setdefault(key, 0)
            else:
                return 1, has_dynamic, f"unsupported matrix axis syntax for {key!r}: {val!r}"

    if flow_target is not None:
        return 1, has_dynamic, f"unterminated flow YAML in matrix ({flow_target[0]})"

    return _count_matrix_counts(base_axes, include_count), has_dynamic, None


def check_registry_consistency(
    pion_workflows: frozenset[str] = PION_WORKFLOWS,
    max_slots: dict[str, int] = MAX_PION_WORKFLOW_SLOTS,
    dynamic_slots: dict[tuple[str, str], int] = DYNAMIC_SLOTS,
) -> list[str]:
    bad: list[str] = []
    missing_caps = sorted(pion_workflows - set(max_slots))
    extra_caps = sorted(set(max_slots) - pion_workflows)
    for wf in missing_caps:
        bad.append(f"scripts/ci-timeouts.py: {wf} in PION_WORKFLOWS is missing from MAX_PION_WORKFLOW_SLOTS")
    for wf in extra_caps:
        bad.append(f"scripts/ci-timeouts.py: {wf} in MAX_PION_WORKFLOW_SLOTS is missing from PION_WORKFLOWS")
    for wf, cap in sorted(max_slots.items()):
        if isinstance(cap, bool) or not isinstance(cap, int) or cap <= 0:
            bad.append(f"scripts/ci-timeouts.py: MAX_PION_WORKFLOW_SLOTS[{wf!r}] must be a positive int, got {cap!r}")
    for (wf, job_name), cap in sorted(dynamic_slots.items()):
        if wf not in pion_workflows:
            bad.append(f"scripts/ci-timeouts.py: DYNAMIC_SLOTS[{wf!r}, {job_name!r}] references non-Pion workflow")
        if isinstance(cap, bool) or not isinstance(cap, int) or cap <= 0:
            bad.append(f"scripts/ci-timeouts.py: DYNAMIC_SLOTS[{wf!r}, {job_name!r}] must be a positive int, got {cap!r}")
    return bad


def check_workflow_file(path: str, root_dir: str) -> list[str]:
    bad: list[str] = []
    name = os.path.relpath(path, root_dir)
    wf = os.path.basename(path)
    jobs, job, in_jobs = [], None, False
    with open(path, encoding="utf-8") as fh:
        for n, line in enumerate(fh, 1):
            # (a job's or a step's minutes are whole: GitHub's runner takes a step's 3.8, 3.5, 3.4 or 3.2 as 3, cutting it
            # up to 48 s early (preview.yml's ios 43924444930, 2026-11-16). A step that must end to the second runs its
            # command under scripts/with-timeout.sh)
            m = re.match(r"^\s*timeout-minutes:\s*(.+?)\s*$", line)
            if m and re.search(r"\d\.\d", m.group(1)):
                bad.append(f"{name}:{n}: timeout-minutes {m.group(1)}: whole minutes only (scripts/with-timeout.sh for seconds)")
            if re.match(r"^jobs:\s*$", line):
                in_jobs = True
                continue
            if in_jobs and re.match(r"^\S", line):
                in_jobs = False
            if not in_jobs:
                continue
            m = re.match(r"^  ([A-Za-z0-9_-]+):\s*(#.*)?$", line)
            if m:
                job = {"name": m.group(1), "timeout": None, "runs": False, "lines": []}
                jobs.append(job)
                continue
            if job is None:
                continue
            job["lines"].append(line)
            m = re.match(r"^    timeout-minutes:\s*(.+?)\s*$", line)
            if m:
                job["timeout"] = m.group(1)
            if re.match(r"^    runs-on:", line):
                job["runs"] = True
    if wf.startswith("pion-") and wf not in PION_WORKFLOWS:
        bad.append(f"{name}: new pion-* workflow must be registered in PION_WORKFLOWS and MAX_PION_WORKFLOW_SLOTS")
    total_slots = 0
    for j in jobs:
        if not j["runs"]:
            continue
        static_slots, has_dynamic, parse_err = job_declared_slots(j["lines"])
        if wf in PION_WORKFLOWS:
            if parse_err is not None:
                bad.append(f"{name}: {j['name']}: {parse_err}")
            elif has_dynamic:
                dyn_cap = DYNAMIC_SLOTS.get((wf, j["name"]))
                if dyn_cap is None:
                    bad.append(
                        f"{name}: {j['name']}: dynamic matrix must declare its upper bound in DYNAMIC_SLOTS"
                    )
                else:
                    total_slots += max(static_slots, dyn_cap)
            else:
                total_slots += static_slots
        t = j["timeout"]
        base_limit = PION_LIMIT if wf in PION_WORKFLOWS else LIMIT
        most = LONGER.get((wf, j["name"]), base_limit)
        m = re.match(r"^\$\{\{ *github\.event_name *(?:== *'(?:push|schedule)'|!= *'(?:schedule|workflow_dispatch)') *&& *(\d+) *\|\| *(\d+) *\}\}$", t or "")
        if t is None:
            bad.append(f"{name}: {j['name']}: no timeout-minutes")
        elif m:
            if int(m.group(1)) > base_limit or int(m.group(2)) > most:
                bad.append(f"{name}: {j['name']}: timeout-minutes {t} (a push's at most {base_limit}, the others' {most})")
        elif not t.isdigit() or int(t) > most:
            bad.append(f"{name}: {j['name']}: timeout-minutes {t} (at most {most})")
    if wf in PION_WORKFLOWS:
        cap = MAX_PION_WORKFLOW_SLOTS.get(wf)
        if cap is None:
            bad.append(f"{name}: missing MAX_PION_WORKFLOW_SLOTS entry for {wf}")
        elif total_slots > cap:
            bad.append(
                f"{name}: {total_slots} declared runner slots exceeds MAX_PION_WORKFLOW_SLOTS cap {cap} "
                f"(optimize or consolidate within {PION_LIMIT}m instead of splitting more VMs)"
            )
    return bad


def self_test() -> int:
    assert PION_LIMIT == 3, f"expected PION_LIMIT == 3, got {PION_LIMIT}"
    reg_errs = check_registry_consistency()
    assert reg_errs == [], reg_errs
    with tempfile.TemporaryDirectory(prefix="ci-timeouts-selftest-") as tmp:
        wf_dir = os.path.join(tmp, ".github", "workflows")
        os.makedirs(wf_dir, exist_ok=True)

        # 1. Static matrix exceeding cap must fail.
        over = os.path.join(wf_dir, "pion-tui.yml")
        with open(over, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  a:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix:\n"
                '        shard: ["1/2", "2/2"]\n'
            )
        errs = check_workflow_file(over, tmp)
        assert any("exceeds MAX_PION_WORKFLOW_SLOTS cap 1" in e for e in errs), errs

        # 2. Unregistered pion-*.yml workflow must fail.
        extra = os.path.join(wf_dir, "pion-extra.yml")
        with open(extra, "w", encoding="utf-8") as fh:
            fh.write("jobs:\n  a:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 3\n")
        errs = check_workflow_file(extra, tmp)
        assert any("must be registered in PION_WORKFLOWS" in e for e in errs), errs

        # 3. Undeclared dynamic matrix inside PION_WORKFLOWS must fail (no bypass via fromJSON).
        dyn = os.path.join(wf_dir, "pion-wasm-vm.yml")
        with open(dyn, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  sneaky:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix:\n"
                "        shard: ${{ fromJSON(needs.plan.outputs.shards) }}\n"
            )
        errs = check_workflow_file(dyn, tmp)
        assert any("dynamic matrix must declare its upper bound in DYNAMIC_SLOTS" in e for e in errs), errs

        # 4. Declared dynamic matrix counts its DYNAMIC_SLOTS bound against MAX_PION_WORKFLOW_SLOTS.
        dyn_ok = os.path.join(wf_dir, "pion-station-main.yml")
        with open(dyn_ok, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  station-host-portable:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix: ${{ fromJSON(needs.plan.outputs.portable_matrix) }}\n"
            )
        assert check_workflow_file(dyn_ok, tmp) == []

        # 5. Block-sequence include matrix counts exact entries.
        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            "        include:\n",
            "          - shard: a\n",
            "            mode: x\n",
            "          - shard: b\n",
        ])
        assert (slots, is_dyn, err) == (2, False, None), (slots, is_dyn, err)

        # 6. Flow-style matrix mapping (`matrix: { ... }`) is counted and cannot bypass slot caps.
        flow = os.path.join(wf_dir, "pion-tui.yml")
        with open(flow, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  a:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                '      matrix: { shard: ["1/2", "2/2"] }\n'
            )
        errs = check_workflow_file(flow, tmp)
        assert any("exceeds MAX_PION_WORKFLOW_SLOTS cap 1" in e for e in errs), errs

        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "      matrix: { include: [{ shard: a }, { shard: b }, { shard: c }] }\n",
        ])
        assert (slots, is_dyn, err) == (3, False, None), (slots, is_dyn, err)

        # 7. Multi-line flow sequence and multi-line `${{ }}` expression are both handled fail-closed.
        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            "        shard: [\n",
            '          "1/3",\n',
            '          "2/3",\n',
            '          "3/3",\n',
            "        ]\n",
        ])
        assert (slots, is_dyn, err) == (3, False, None), (slots, is_dyn, err)

        multiline_dyn = os.path.join(wf_dir, "pion-wasm-vm.yml")
        with open(multiline_dyn, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  sneaky:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix:\n"
                "        shard: >-\n"
                "          ${{ fromJSON(needs.plan.outputs.shards) }}\n"
            )
        errs = check_workflow_file(multiline_dyn, tmp)
        assert any("dynamic matrix must declare its upper bound in DYNAMIC_SLOTS" in e for e in errs), errs

        # 8. Unparseable flow matrix fails closed instead of silently counting as 1.
        broken = os.path.join(wf_dir, "pion-tui.yml")
        with open(broken, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  a:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix: { shard: [a, b\n"
            )
        errs = check_workflow_file(broken, tmp)
        assert any("unterminated flow YAML" in e for e in errs), errs

        # 9. Combined base axes + include counts upper bound (product + include_count).
        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            "        shard: [a]\n",
            "        include:\n",
            "          - shard: b\n",
        ])
        assert (slots, is_dyn, err) == (2, False, None), (slots, is_dyn, err)

        # 10. Registry consistency negative proofs (missing/extra/bool caps, non-Pion dynamic entry).
        assert any("missing from MAX_PION_WORKFLOW_SLOTS" in e for e in check_registry_consistency(
            frozenset({"pion-a.yml", "pion-b.yml"}), {"pion-a.yml": 1}, {},
        ))
        assert any("missing from PION_WORKFLOWS" in e for e in check_registry_consistency(
            frozenset({"pion-a.yml"}), {"pion-a.yml": 1, "pion-extra.yml": 1}, {},
        ))
        assert any("positive int" in e for e in check_registry_consistency(
            frozenset({"pion-a.yml"}), {"pion-a.yml": True}, {},
        ))
        assert any("non-Pion workflow" in e for e in check_registry_consistency(
            frozenset({"pion-a.yml"}), {"pion-a.yml": 1}, {("other.yml", "j"): 2},
        ))

        # 11. 4-space strategy nesting, unsupported matrix keys (quoted/merge), and bare `-` sequence items.
        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "        matrix:\n",
            "            shard: [a, b]\n",
        ])
        assert (slots, is_dyn, err) == (2, False, None), (slots, is_dyn, err)
        _, _, err = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            '        "shard": [a, b]\n',
        ])
        assert err and "unsupported matrix entry" in err, err
        slots, is_dyn, err = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            "        include:\n",
            "          -\n",
            "            shard: a\n",
            "          -\n",
            "            shard: b\n",
        ])
        assert (slots, is_dyn, err) == (2, False, None), (slots, is_dyn, err)
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--self-test"]:
        return self_test()
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    bad: list[str] = check_registry_consistency()
    for path in sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))):
        bad.extend(check_workflow_file(path, root))
    for b in bad:
        print(b)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
