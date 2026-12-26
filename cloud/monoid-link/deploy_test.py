import copy
import hashlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("monoid_link_deploy", HERE / "deploy.py")
assert SPEC and SPEC.loader
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)

VALID_WORKER_JS = (
    'import { DurableObject } from "cloudflare:workers";\n'
    "export class UserDO extends DurableObject {}\n"
    "export class ChannelDO extends DurableObject {}\n"
    "export class DirectoryDO extends DurableObject {}\n"
    "export class WsConnDO extends DurableObject {}\n"
    "export class RelayRoomDO extends DurableObject {}\n"
    "export default {\n"
    "  async fetch(req, env) {\n"
    "    const url = new URL(req.url);\n"
    '    if (url.pathname === "/healthz") return Response.json({ ok: true });\n'
    '    if (url.pathname === "/api/v1/auth/register" && req.method === "POST") {\n'
    '      return Response.json({ error: "password_auth_disabled" }, { status: 403 });\n'
    "    }\n"
    '    return Response.json({ error: "not_found" }, { status: 404 });\n'
    "  },\n"
    "};\n"
)


def make_bundle(root: Path, *, with_cli_asset: bool = True, manifest_format: str = "list") -> Path:
    bundle = root / "dist-bundle"
    (bundle / "dist").mkdir(parents=True)
    worker_bytes = VALID_WORKER_JS.encode("utf-8")
    (bundle / "dist" / "index.js").write_bytes(worker_bytes)

    items = [
        {
            "path": "dist/index.js",
            "sha256": hashlib.sha256(worker_bytes).hexdigest(),
            "bytes": len(worker_bytes),
        }
    ]
    if with_cli_asset:
        asset_bytes = b"#!/bin/sh\necho monoid-link-cli\n"
        asset_hash = hashlib.sha256(asset_bytes).hexdigest()
        asset_rel = f"cli-assets/cli/{asset_hash}/monoid-link-test.txt"
        asset_path = bundle / asset_rel
        asset_path.parent.mkdir(parents=True)
        asset_path.write_bytes(asset_bytes)
        items.append({"path": asset_rel, "sha256": asset_hash, "bytes": len(asset_bytes)})

    if manifest_format == "list":
        manifest = {"files": items}
    else:
        manifest = {"files": {item["path"]: {"sha256": item["sha256"], "size": item["bytes"]} for item in items}}
    (bundle / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return bundle


def write_template(root: Path, cfg: dict) -> Path:
    path = root / "wrangler.jsonc"
    path.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    return path


class MonoidLinkDeployTests(unittest.TestCase):
    def test_valid_bundle_and_real_wrangler_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle = make_bundle(root, with_cli_asset=True, manifest_format="list")
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = deploy.main(["--bundle-dir", str(bundle), "--dry-run"])
            self.assertEqual(rc, 0)
            output = stdout.getvalue()
            self.assertIn("Rendered Wrangler config (dry-run, no account_id)", output)
            self.assertIn('"name": "monoid-link-server"', output)
            self.assertNotIn('"account_id"', output)
            self.assertIn("env.USERS (UserDO)", output)
            self.assertIn("env.CLI_ASSETS", output)
            self.assertIn("env.CONNECT_RATE_LIMITER", output)
            self.assertIn("env.PAIR_RATE_LIMITER", output)
            self.assertIn("env.GUEST_SIGNUP_LIMITER", output)
            self.assertIn("env.CF_VERSION_METADATA", output)
            self.assertIn("--dry-run: exiting now.", output)

            rendered_header = "=== Rendered Wrangler config (dry-run, no account_id) ===\n"
            wrangler_header = "\n=== Running pinned wrangler deploy --dry-run ==="
            rendered_raw = output.split(rendered_header, 1)[1].split(wrangler_header, 1)[0]
            rendered_cfg = json.loads(rendered_raw)
            self.assertTrue(deploy.strict_equal(rendered_cfg.get("ratelimits"), deploy.EXPECTED_RATELIMITS))

    def test_dict_manifest_and_empty_assets_verify(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle = make_bundle(root, with_cli_asset=False, manifest_format="dict")
            verified, staged_main, staged_assets = deploy.validate_and_stage_bundle(bundle, root / "stage")
            self.assertEqual(verified, ["dist/index.js"])
            assert staged_main is not None and staged_assets is not None
            self.assertTrue(staged_main.is_file())
            self.assertEqual(list(staged_assets.iterdir()), [])

    def test_a_binding_that_only_the_source_has_stops_the_deployment(self):
        source = """
name = "worker"
[vars]
SECRET_LOOKING = "value-in-vars"
[assets]
binding = "CLI_ASSETS"
[version_metadata]
binding = "CF_VERSION_METADATA"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["UserDO"]
""" + "".join(
            f'[[durable_objects.bindings]]\nname = "{b["name"]}"\nclass_name = "{b["class_name"]}"\n' for b in deploy.EXPECTED_DO_BINDINGS
        ) + "".join(f'[[ratelimits]]\nname = "{r["name"]}"\nnamespace_id = "1"\n' for r in deploy.EXPECTED_RATELIMITS)

        def check(text):
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "wrangler.toml"
                path.write_text(text, encoding="utf-8")
                out, err = io.StringIO(), io.StringIO()
                try:
                    with redirect_stdout(out), mock.patch("sys.stderr", err):
                        rc = deploy.main(["--check-source-bindings", str(path)])
                except SystemExit as stop:
                    rc = stop.code
                return rc, out.getvalue() + err.getvalue()

        rc, said = check(source)
        self.assertEqual(rc, 0, said)
        self.assertNotIn("does not use", said)
        # An older source, as in a rollback.
        rc, said = check(source.replace('[version_metadata]\nbinding = "CF_VERSION_METADATA"\n', ""))
        self.assertEqual(rc, 0, said)
        self.assertIn("does not use: CF_VERSION_METADATA\n", said)
        for label, text, name in (
            ("a kind not used so far", source + '[[kv_namespaces]]\nbinding = "NEW_STORE"\nid = "private-id"\n', "NEW_STORE"),
            ("a kind that nests its list", source + '[[queues.producers]]\nbinding = "NEW_QUEUE"\nqueue = "private-id"\n', "NEW_QUEUE"),
            ("renamed", source.replace('"USERS"', '"PEOPLE"'), "PEOPLE"),
        ):
            with self.subTest(label):
                rc, said = check(text)
                self.assertNotEqual(rc, 0)
                self.assertIn(name, said)
                self.assertNotIn("private-id", said)
                self.assertNotIn("value-in-vars", said)
        rc, said = check('value-in-vars = "unfinished')
        self.assertNotEqual(rc, 0)
        self.assertNotIn("value-in-vars", said)

    def test_allowlist_rejects_mutations(self):
        base = deploy.parse_jsonc_strict(deploy.DEFAULT_TEMPLATE)
        mutations = []

        extra_top = copy.deepcopy(base)
        extra_top["unexpected_key"] = True
        mutations.append(("extra top-level key", extra_top))

        with_build = copy.deepcopy(base)
        with_build["build"] = {"command": "echo pwned"}
        mutations.append(("build field", with_build))

        extra_binding = copy.deepcopy(base)
        extra_binding["durable_objects"]["bindings"].append({"name": "EXTRA", "class_name": "ExtraDO"})
        mutations.append(("extra DO binding", extra_binding))

        no_version = copy.deepcopy(base)
        del no_version["version_metadata"]
        mutations.append(("missing version metadata", no_version))

        extra_route = copy.deepcopy(base)
        extra_route["routes"].append({"pattern": "extra.monoid.build", "custom_domain": True})
        mutations.append(("extra route", extra_route))

        app_route = copy.deepcopy(base)
        app_route["routes"] = [{"pattern": "app.monoid.build", "custom_domain": True}]
        mutations.append(("app.monoid.build route", app_route))

        no_custom_domain = copy.deepcopy(base)
        no_custom_domain["routes"] = [{"pattern": "link.monoid.build"}]
        mutations.append(("missing custom_domain true", no_custom_domain))

        extra_var = copy.deepcopy(base)
        extra_var["vars"]["EXTRA_VAR"] = "1"
        mutations.append(("extra var", extra_var))

        bad_name = copy.deepcopy(base)
        bad_name["name"] = "stillfail-cloud"
        mutations.append(("tampered Worker name", bad_name))

        non_sqlite = copy.deepcopy(base)
        non_sqlite["migrations"] = [
            {
                "tag": "monoid-link-v1",
                "new_classes": ["UserDO", "ChannelDO", "DirectoryDO", "WsConnDO", "RelayRoomDO"],
            }
        ]
        mutations.append(("non-sqlite migration", non_sqlite))

        bool_int_confusion = copy.deepcopy(base)
        bool_int_confusion["workers_dev"] = 0
        mutations.append(("bool/int confusion on workers_dev", bool_int_confusion))

        missing_ratelimits = copy.deepcopy(base)
        del missing_ratelimits["ratelimits"]
        mutations.append(("missing ratelimits", missing_ratelimits))

        extra_ratelimit = copy.deepcopy(base)
        extra_ratelimit["ratelimits"].append(
            {"name": "EXTRA_RATE_LIMITER", "namespace_id": "1004", "simple": {"limit": 10, "period": 60}}
        )
        mutations.append(("extra ratelimit binding", extra_ratelimit))

        fewer_ratelimits = copy.deepcopy(base)
        fewer_ratelimits["ratelimits"] = fewer_ratelimits["ratelimits"][:2]
        mutations.append(("missing third ratelimit binding", fewer_ratelimits))

        reordered_ratelimits = copy.deepcopy(base)
        reordered_ratelimits["ratelimits"] = list(reversed(reordered_ratelimits["ratelimits"]))
        mutations.append(("reordered ratelimits", reordered_ratelimits))

        extra_ratelimit_key = copy.deepcopy(base)
        extra_ratelimit_key["ratelimits"][0]["extra"] = "bad"
        mutations.append(("extra key in ratelimit binding", extra_ratelimit_key))

        missing_simple_key = copy.deepcopy(base)
        del missing_simple_key["ratelimits"][0]["simple"]
        mutations.append(("missing simple in ratelimit binding", missing_simple_key))

        extra_simple_key = copy.deepcopy(base)
        extra_simple_key["ratelimits"][0]["simple"]["burst"] = 10
        mutations.append(("extra key in ratelimit simple", extra_simple_key))

        tampered_ratelimit_name = copy.deepcopy(base)
        tampered_ratelimit_name["ratelimits"][0]["name"] = "OTHER_RATE_LIMITER"
        mutations.append(("tampered ratelimit name", tampered_ratelimit_name))

        tampered_namespace_id = copy.deepcopy(base)
        tampered_namespace_id["ratelimits"][0]["namespace_id"] = "9999"
        mutations.append(("tampered ratelimit namespace_id", tampered_namespace_id))

        int_namespace_id = copy.deepcopy(base)
        int_namespace_id["ratelimits"][0]["namespace_id"] = 1001
        mutations.append(("int ratelimit namespace_id", int_namespace_id))

        tampered_limit = copy.deepcopy(base)
        tampered_limit["ratelimits"][0]["simple"]["limit"] = 121
        mutations.append(("tampered ratelimit limit", tampered_limit))

        tampered_period = copy.deepcopy(base)
        tampered_period["ratelimits"][1]["simple"]["period"] = 10
        mutations.append(("tampered ratelimit period", tampered_period))

        for field, bad_val in (
            ("limit", True),
            ("limit", False),
            ("period", True),
            ("period", False),
            ("limit", 120.0),
            ("period", 60.0),
        ):
            mutated = copy.deepcopy(base)
            mutated["ratelimits"][0]["simple"][field] = bad_val
            mutations.append((f"ratelimit simple.{field}={bad_val!r}", mutated))

        for label, mutated in mutations:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                bundle = make_bundle(root, with_cli_asset=False)
                tpl = write_template(root, mutated)
                stderr = io.StringIO()
                with mock.patch("sys.stderr", stderr):
                    with self.assertRaises(SystemExit):
                        deploy.main(["--bundle-dir", str(bundle), "--config-template", str(tpl), "--dry-run"])
                if "ratelimit" in label:
                    self.assertIn("ratelimits", stderr.getvalue())

        # Also exercise rendered-config allowlist checks directly for ratelimits.
        rendered_base = {
            **base,
            "main": "/tmp/staged/dist/index.js",
            "assets": {**base["assets"], "directory": "/tmp/staged/assets"},
        }
        for label, mutated in (
            ("rendered missing ratelimits", {k: v for k, v in rendered_base.items() if k != "ratelimits"}),
            (
                "rendered extra ratelimit",
                {
                    **rendered_base,
                    "ratelimits": [
                        *copy.deepcopy(rendered_base["ratelimits"]),
                        {"name": "EXTRA", "namespace_id": "1004", "simple": {"limit": 1, "period": 60}},
                    ],
                },
            ),
            (
                "rendered bool limit",
                {
                    **rendered_base,
                    "ratelimits": [
                        {
                            **rendered_base["ratelimits"][0],
                            "simple": {"limit": True, "period": 60},
                        },
                        copy.deepcopy(rendered_base["ratelimits"][1]),
                        copy.deepcopy(rendered_base["ratelimits"][2]),
                    ],
                },
            ),
            (
                "rendered bool period",
                {
                    **rendered_base,
                    "ratelimits": [
                        copy.deepcopy(rendered_base["ratelimits"][0]),
                        {
                            **rendered_base["ratelimits"][1],
                            "simple": {"limit": 20, "period": False},
                        },
                        copy.deepcopy(rendered_base["ratelimits"][2]),
                    ],
                },
            ),
        ):
            with self.subTest(case=label):
                stderr = io.StringIO()
                with mock.patch("sys.stderr", stderr):
                    with self.assertRaises(SystemExit):
                        deploy.assert_exact_rendered_config(
                            mutated,
                            expected_main="/tmp/staged/dist/index.js",
                            expected_assets_dir="/tmp/staged/assets",
                            account_id=None,
                        )
                self.assertIn("ratelimits", stderr.getvalue())

    def test_second_line_collision_scan_independently_rejects(self):
        existing_names, existing_hosts = deploy.scan_existing_monoid_cloud(deploy.CLOUD_DIR)
        self.assertIn("stillfail-cloud", existing_names)
        self.assertIn("stillfail-relay", existing_names)
        self.assertIn("youdid-wtf-site", existing_names)
        self.assertIn("app.monoid.build", existing_hosts)
        self.assertIn("org.monoid.build", existing_hosts)
        self.assertIn("admin.monoid.build", existing_hosts)
        self.assertIn("monoid.build", existing_hosts)
        self.assertIn("still.fail", existing_hosts)
        self.assertIn("3720.org", existing_hosts)

        bad_configs = [
            {"name": "stillfail-cloud", "routes": [{"pattern": "link.monoid.build", "custom_domain": True}]},
            {"name": "stillfail-other", "routes": [{"pattern": "link.monoid.build", "custom_domain": True}]},
            {"name": "monoid-link-server", "routes": [{"pattern": "app.monoid.build", "custom_domain": True}]},
            {"name": "monoid-link-server", "routes": [{"pattern": "monoid.build", "custom_domain": True}]},
            {"name": "monoid-link-server", "routes": [{"pattern": "*.monoid.build", "custom_domain": True}]},
        ]
        for cfg in bad_configs:
            with self.subTest(cfg=cfg), self.assertRaises(SystemExit):
                deploy.assert_no_collision_with_monoid_cloud(cfg, deploy.CLOUD_DIR)

    def test_bundle_rejects_disallowed_files_symlinks_and_hash_mismatch(self):
        # wrangler.toml
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            (bundle / "wrangler.toml").write_text('name = "evil"\n', encoding="utf-8")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

        # package.json
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            (bundle / "package.json").write_text('{"scripts":{"postinstall":"id"}}\n', encoding="utf-8")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

        # symlink
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle = make_bundle(root, with_cli_asset=False)
            target = root / "outside.txt"
            target.write_text("secret", encoding="utf-8")
            os.symlink(target, bundle / "dist" / "link.js")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

        # sha256 mismatch
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            (bundle / "dist" / "index.js").write_text(VALID_WORKER_JS + "// tampered\n", encoding="utf-8")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

        # path traversal in manifest
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            manifest = {"files": [{"path": "../escape.js", "sha256": "0" * 64, "bytes": 0}]}
            (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

        # non-hex cli-assets directory
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            bad_asset = bundle / "cli-assets" / "cli" / "not-a-sha256" / "bin"
            bad_asset.parent.mkdir(parents=True)
            data = b"x"
            bad_asset.write_bytes(data)
            manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
            manifest["files"].append(
                {
                    "path": "cli-assets/cli/not-a-sha256/bin",
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "bytes": len(data),
                }
            )
            (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with self.assertRaises(SystemExit):
                deploy.validate_and_stage_bundle(bundle)

    def test_jwks_hash_mismatch_fails_post_deploy_check(self):
        jwks_before = json.dumps({"keys": [{"kty": "OKP", "crv": "Ed25519", "x": "abc"}]}).encode()
        jwks_after = json.dumps({"keys": [{"kty": "OKP", "crv": "Ed25519", "x": "def"}]}).encode()

        def fake_http(url, **_kwargs):
            if url == deploy.APP_HEALTHZ_URL:
                return 200, "application/json", b'{"ok":true}'
            if url == deploy.APP_JWKS_URL:
                return 200, "application/json", jwks_after
            raise AssertionError(url)

        before_hash = hashlib.sha256(jwks_before).hexdigest()
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http):
            with self.assertRaises(SystemExit):
                deploy.check_app_monoid_build(expected_jwks_sha256=before_hash)

    def test_dry_run_strips_cloudflare_token_from_wrangler_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = make_bundle(Path(tmp), with_cli_asset=False)
            seen_envs = []

            def fake_run(cmd, cwd, env, text, capture_output):
                seen_envs.append(dict(env))
                return mock.Mock(returncode=0, stdout="--dry-run: exiting now.\n", stderr="")

            with mock.patch.dict(
                os.environ,
                {"CLOUDFLARE_API_TOKEN": "should-not-leak", "CLOUDFLARE_ACCOUNT_ID": "0" * 32},
                clear=False,
            ), mock.patch.object(deploy.subprocess, "run", side_effect=fake_run):
                deploy.main(["--bundle-dir", str(bundle), "--dry-run"])

            self.assertEqual(len(seen_envs), 1)
            self.assertNotIn("CLOUDFLARE_API_TOKEN", seen_envs[0])
            self.assertNotIn("CLOUDFLARE_ACCOUNT_ID", seen_envs[0])

    def test_propagation_retry_window_and_already_deployed_message(self):
        self.assertEqual(deploy.PROPAGATION_MAX_ATTEMPTS, 30)
        self.assertEqual(deploy.PROPAGATION_INTERVAL_SECONDS, 10.0)
        self.assertEqual(deploy.PROPAGATION_TIMEOUT_SECONDS, 300.0)

        attempts = {"count": 0}

        def flaky_then_ok():
            attempts["count"] += 1
            if attempts["count"] < 3:
                raise OSError("dns pending")

        with mock.patch.object(deploy.time, "sleep") as sleep:
            deploy._probe_with_propagation_retry("GET /healthz", flaky_then_ok, max_attempts=5, interval_seconds=10.0)
        self.assertEqual(attempts["count"], 3)
        self.assertEqual(sleep.call_args_list, [mock.call(10.0), mock.call(10.0)])

        stderr = io.StringIO()
        with mock.patch.object(deploy.time, "sleep") as sleep, mock.patch("sys.stderr", stderr):
            with self.assertRaises(SystemExit):
                deploy._probe_with_propagation_retry(
                    "GET https://link.monoid.build/healthz",
                    mock.Mock(side_effect=OSError("tls pending")),
                    max_attempts=30,
                    interval_seconds=10.0,
                )
        self.assertEqual(sleep.call_count, 29)
        msg = stderr.getvalue()
        self.assertIn("Worker `monoid-link-server` 已经部署成功", msg)
        self.assertIn("自定义域名 `link.monoid.build` 在 5 分钟内尚未就绪", msg)
        self.assertIn("请勿误判为未部署", msg)

        calls = {"n": 0}

        def always_fail(*_args, **_kwargs):
            calls["n"] += 1
            raise OSError("still propagating")

        clock = {"now": 100.0}

        def fake_monotonic():
            return clock["now"]

        def fake_sleep(seconds):
            clock["now"] += seconds

        stderr2 = io.StringIO()
        with mock.patch.object(deploy, "_http_request", side_effect=always_fail), \
                mock.patch.object(deploy.time, "monotonic", side_effect=fake_monotonic), \
                mock.patch.object(deploy.time, "sleep", side_effect=fake_sleep), \
                mock.patch("sys.stderr", stderr2):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build()
        self.assertLessEqual(calls["n"], 30)
        self.assertIn("已经部署成功", stderr2.getvalue())

        # Class 1: /healthz returns Cloudflare 502 -> treated as domain not ready yet.
        stderr_502 = io.StringIO()
        with mock.patch.object(deploy, "_http_request", return_value=(502, "text/html", b"bad gateway")), \
                mock.patch.object(deploy.time, "monotonic", side_effect=lambda: 0.0), \
                mock.patch.object(deploy.time, "sleep") as sleep_502, \
                mock.patch("sys.stderr", stderr_502):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build(max_attempts=3, interval_seconds=10.0)
        self.assertEqual(sleep_502.call_count, 2)
        self.assertIn("域名", stderr_502.getvalue())
        self.assertIn("尚未就绪", stderr_502.getvalue())
        self.assertIn("DNS/SSL", stderr_502.getvalue())

    def test_post_deploy_check_failure_distinguished_from_domain_not_ready(self):
        self.assertEqual(deploy.CHECK_FAILURE_MAX_ATTEMPTS, 3)

        # Class 2: /healthz is 200 {"ok":true}, but POST /api/v1/auth/register returns 200.
        reg_calls = {"n": 0}

        def fake_http_reg_200(url, method="GET", **_kwargs):
            if url == f"{deploy.LINK_BASE_URL}/healthz":
                return 200, "application/json", b'{"ok":true}'
            if url == f"{deploy.LINK_BASE_URL}/api/v1/auth/register" and method == "POST":
                reg_calls["n"] += 1
                return 200, "application/json", b'{"created":true}'
            raise AssertionError(f"unexpected {method} {url}")

        stderr = io.StringIO()
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http_reg_200), \
                mock.patch.object(deploy.time, "sleep") as sleep, \
                mock.patch("sys.stderr", stderr):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build(interval_seconds=10.0)
        self.assertEqual(reg_calls["n"], 3)
        self.assertEqual(sleep.call_args_list, [mock.call(10.0), mock.call(10.0)])
        msg = stderr.getvalue()
        self.assertIn("新版本已在 `link.monoid.build` 上线，但部署后检查不通过", msg)
        self.assertIn("POST https://link.monoid.build/api/v1/auth/register", msg)
        self.assertIn("HTTP 200", msg)
        self.assertIn("created", msg)
        self.assertIn("deploy-link.yml", msg)
        for forbidden in ("not ready", "域名尚未就绪", "尚未就绪", "dns", "ssl"):
            self.assertNotIn(forbidden, msg.lower())

        # Class 2: /healthz and register pass, GET / returns 200 HTML.
        root_calls = {"n": 0}

        def fake_http_root_200(url, method="GET", **_kwargs):
            if url == f"{deploy.LINK_BASE_URL}/healthz":
                return 200, "application/json", b'{"ok":true}'
            if url == f"{deploy.LINK_BASE_URL}/api/v1/auth/register" and method == "POST":
                return 403, "application/json", b'{"error":"password_auth_disabled"}'
            if url == f"{deploy.LINK_BASE_URL}/":
                root_calls["n"] += 1
                return 200, "text/html", b"<html>wrong app</html>"
            raise AssertionError(f"unexpected {method} {url}")

        stderr_root = io.StringIO()
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http_root_200), \
                mock.patch.object(deploy.time, "sleep") as sleep_root, \
                mock.patch("sys.stderr", stderr_root):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build(interval_seconds=10.0)
        self.assertEqual(root_calls["n"], 3)
        self.assertEqual(sleep_root.call_args_list, [mock.call(10.0), mock.call(10.0)])
        root_msg = stderr_root.getvalue()
        self.assertIn("新版本已在 `link.monoid.build` 上线，但部署后检查不通过", root_msg)
        self.assertIn("GET https://link.monoid.build/", root_msg)
        self.assertIn("HTTP 200", root_msg)
        for forbidden in ("not ready", "域名尚未就绪", "尚未就绪", "dns", "ssl"):
            self.assertNotIn(forbidden, root_msg.lower())

        # Convergence: one bad register response followed by 403 passes.
        seq = iter([
            (200, "application/json", b'{"ok":true}'),
            (200, "application/json", b'{"old":true}'),
            (403, "application/json", b'{"error":"password_auth_disabled"}'),
            (404, "application/json", b'{"error":"not_found"}'),
            (401, "application/json", b'{"code":"unauthorized"}'),
        ])
        with mock.patch.object(deploy, "_http_request", side_effect=lambda *_a, **_kw: next(seq)), \
                mock.patch.object(deploy.time, "sleep") as sleep_conv:
            deploy.check_link_monoid_build(interval_seconds=10.0)
        self.assertEqual(sleep_conv.call_args_list, [mock.call(10.0)])

    def test_post_deploy_check_fails_when_the_worker_cannot_read_the_sign_in_keys(self):
        self.assertIn("global_fetch_strictly_public", deploy.COMPATIBILITY_FLAGS)
        sign_in = [503, 503, 503]
        sent = []

        def fake_http(url, method="GET", body=None, **_kwargs):
            if url == f"{deploy.LINK_BASE_URL}/healthz":
                return 200, "application/json", b'{"ok":true}'
            if url == f"{deploy.LINK_BASE_URL}/api/v1/auth/register":
                return 403, "application/json", b'{"error":"password_auth_disabled"}'
            if url == f"{deploy.LINK_BASE_URL}/":
                return 404, "application/json", b'{"error":"not_found"}'
            if url == f"{deploy.LINK_BASE_URL}/api/v1/auth/monoid" and method == "POST":
                sent.append(json.loads(body))
                return sign_in.pop(0), "application/json", b'{"code":"unavailable"}'
            raise AssertionError(f"unexpected {method} {url}")

        stderr = io.StringIO()
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http), \
                mock.patch.object(deploy.time, "sleep") as sleep, \
                mock.patch("sys.stderr", stderr):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build(interval_seconds=10.0)
        self.assertEqual(sleep.call_args_list, [mock.call(12.0), mock.call(12.0)])
        msg = stderr.getvalue()
        self.assertIn("部署后检查不通过：POST https://link.monoid.build/api/v1/auth/monoid", msg)
        self.assertIn("HTTP 503", msg)
        self.assertNotIn("尚未就绪", msg)
        self.assertEqual(set(sent[0]), {"identity_token", "verifier"})
        self.assertEqual([len(part) for part in sent[0]["identity_token"].split(".")][2], 86)

        # Any answer but a refusal is wrong, a session above all. A refusal passes, also after a failed read.
        sign_in[:] = [200, 200, 200]
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http), \
                mock.patch.object(deploy.time, "sleep"), mock.patch("sys.stderr", io.StringIO()):
            with self.assertRaises(SystemExit):
                deploy.check_link_monoid_build(interval_seconds=10.0)
        sign_in[:] = [503, 401]
        with mock.patch.object(deploy, "_http_request", side_effect=fake_http), \
                mock.patch.object(deploy.time, "sleep"):
            deploy.check_link_monoid_build(interval_seconds=10.0)
        self.assertEqual(sign_in, [])


if __name__ == "__main__":
    unittest.main()
