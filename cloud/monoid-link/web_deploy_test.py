import copy
import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("monoid_link_web_deploy", HERE / "web_deploy.py")
assert SPEC and SPEC.loader
web = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(web)

COMMIT = "a" * 40
ACCOUNT = "0" * 32
CSP = "content-security-policy"
WORKER = f"const HEADERS = {json.dumps(list(web.PAGE_HEADERS.items()))};\nexport default {{}};\n".encode()
JS, JS_BR = "assets/0123abcd/host.js", "assets/0123abcd/host.js.br"
DIST = {
    "index.html": b"<!doctype html><title>monoid.link</title>",
    "join.html": b"<!doctype html><title>join</title>",
    "_headers": (
        f"/*\n  Content-Security-Policy: {web.PAGE_HEADERS[CSP]}\n"
        "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n"
    ).encode(),
    JS: b"start();",
    JS_BR: b"\x8b\x03\x80start();\x03",
}


def pack(root: Path, dist: dict[str, bytes] = DIST, commit: str = COMMIT, worker: bytes = WORKER):
    source = root / "source"
    for rel, data in dist.items():
        (source / "dist" / rel).parent.mkdir(parents=True, exist_ok=True)
        (source / "dist" / rel).write_bytes(data)
    (source / "index.js").write_bytes(worker)
    return web.pack(source / "dist", source / "index.js", commit, root / "bundle")


class Site:
    """The site as it should answer, with some answers replaced."""

    def __init__(self, files, changed=None):
        self.changed = changed or {}
        self.asked = []
        self.asked_at = {}
        self.answers = {(web.SERVER_HEALTH, "identity"): (200, {}, b'{"ok":true}')}
        for path, status in web.ANSWERS:
            self.answers[web.SITE + path, "identity"] = (status, {}, b"{}")
        for rel, data in files.items():
            if rel.startswith("site/") and rel != "site/_headers":
                path, encoding = web.address(rel.removeprefix("site/"))
                headers = dict(web.PAGE_HEADERS) if path in ("/", "/join") else {}
                if encoding != "identity":
                    headers["content-encoding"] = encoding
                self.answers[web.SITE + path, encoding] = (200, headers, data)
        self.answers["http://monoid.link/join", "identity"] = (308, {"location": "https://monoid.link/join"}, b"")

    def get(self, url, encoding="identity"):
        self.asked.append(url)
        self.asked_at.setdefault(url, web.time.monotonic())
        status, headers, body = self.changed.get((url, encoding)) or self.answers[url, encoding]
        message = Message()
        for name, value in headers.items() if isinstance(headers, dict) else headers:
            message[name] = value
        return status, message, body


class WebDeployTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        clock = {"now": 0.0}
        self.clock = clock
        self.enterContext(mock.patch.object(web.time, "monotonic", side_effect=lambda: clock["now"]))
        self.enterContext(mock.patch.object(web.time, "sleep", side_effect=lambda s: clock.update(now=clock["now"] + s)))

    def refused(self, call, said: str):
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as stopped:
            call()
        self.assertNotEqual(stopped.exception.code, 0)
        self.assertRegex(stderr.getvalue(), said)

    def test_the_same_build_gives_the_same_manifest(self):
        first = pack(self.root / "one")
        self.assertEqual(first.manifest_sha256, pack(self.root / "two").manifest_sha256)
        self.assertEqual(first.files["site/index.html"], DIST["index.html"])
        self.assertEqual(first.files["worker/index.js"], WORKER)
        self.assertNotEqual(first.manifest_sha256, pack(self.root / "three", commit="b" * 40).manifest_sha256)
        other = pack(self.root / "four", {**DIST, "index.html": b"<!doctype html>"})
        self.assertNotEqual(first.manifest_sha256, other.manifest_sha256)

    def test_a_build_with_a_file_of_another_name_is_refused(self):
        names = ("_redirects", "_worker.js", ".assetsignore", ".env", "assets/.x/host.js", "a b.js", "host.js.", "assets./a.js")
        for index, name in enumerate(names):
            with self.subTest(name=name):
                self.refused(lambda: pack(self.root / str(index), {**DIST, name: b"x"}), "a file of this name")

    def test_a_build_that_misses_a_page_or_has_an_empty_file_is_refused(self):
        without = {rel: data for rel, data in DIST.items() if rel != "join.html"}
        self.refused(lambda: pack(self.root / "one", without), r"missing from the bundle: \['site/join.html'\]")
        self.refused(lambda: pack(self.root / "two", {**DIST, "index.html": b""}), "an empty file: site/index.html")

    def test_what_a_browser_unpacks_is_the_plain_file(self):
        packed = {
            "other code": {**DIST, JS_BR: b"\x8b\x03\x80other();\x03"},
            "nothing": {**DIST, JS_BR: b"\x3b"},
            "not Brotli": {**DIST, JS_BR: DIST[JS]},
            "cut": {**DIST, JS_BR: DIST[JS_BR][:-2]},
            "no plain file": {rel: data for rel, data in DIST.items() if rel != JS},
        }
        for name, dist in packed.items():
            with self.subTest(name=name):
                self.refused(lambda: pack(self.root / name, dist), f"not the plain file, packed: site/{JS_BR}")

    def test_names_that_differ_only_in_case_are_refused(self):
        self.refused(lambda: pack(self.root, {**DIST, "assets/0123abcd/Host.js": DIST[JS]}), "differ only in case")

    def test_a_worker_with_another_policy_is_refused(self):
        loose = WORKER.replace(b"script-src 'self'", b"script-src 'self' https:")
        self.refused(lambda: pack(self.root, worker=loose), "the Worker does not say content-security-policy")

    def test_the_same_policy_must_be_in_both_files_and_on_both_pages(self):
        new = web.PAGE_HEADERS[CSP]
        old = web.PREVIOUS_CSP
        for tag, policy, other in [("new", new, old), ("rollback", old, new)]:
            with self.subTest(tag=tag):
                worker = WORKER.replace(new.encode(), policy.encode())
                dist = {**DIST, "_headers": DIST["_headers"].replace(new.encode(), policy.encode())}
                bundle = pack(self.root / tag, dist, worker=worker)
                site = Site(bundle.files)
                for page in ["/", "/join"]:
                    site.answers[web.SITE + page, "identity"][1][CSP] = policy
                self.until_right(bundle, site.get)
                for page in ["/", "/join"]:
                    headers = site.answers[web.SITE + page, "identity"][1]
                    headers[CSP] = other
                    self.refused(lambda: self.until_right(bundle, site.get), f"{page} has {CSP}")
                    headers[CSP] = policy

                mismatched = worker.replace(policy.encode(), other.encode())
                self.refused(lambda: pack(self.root / (tag + "-mixed"), dist, worker=mismatched), "the Worker does not say " + CSP)

    def test_changing_both_copies_does_not_make_another_policy_valid(self):
        policy = web.PAGE_HEADERS[CSP].encode()
        for tag, changed in [
            ("missing", policy.replace(b"object-src 'none'; ", b"")),
            ("source", policy.replace(b"img-src 'self'", b"img-src 'self' https:")),
            ("longer", policy + b"; media-src https:"),
        ]:
            with self.subTest(tag=tag):
                worker = WORKER.replace(policy, changed)
                dist = {**DIST, "_headers": DIST["_headers"].replace(policy, changed)}
                self.refused(lambda: pack(self.root / tag, dist, worker=worker), "content-security-policy")
        for tag, value in [("without", b"/*\n"), ("twice", DIST["_headers"] * 2)]:
            self.refused(lambda: pack(self.root / tag, {**DIST, "_headers": value}), "content-security-policy")

    def test_compressed_pages_must_have_the_same_headers(self):
        dist = {**DIST, "join.html": DIST[JS], "join.html.br": DIST[JS_BR]}
        bundle = pack(self.root, dist)
        site = Site(bundle.files)
        self.until_right(bundle, site.get)
        site.answers[web.SITE + "/join", "br"][1][CSP] = web.PREVIOUS_CSP
        self.refused(lambda: self.until_right(bundle, site.get), "/join has " + CSP)

    def test_a_bundle_that_changed_after_it_was_packed_is_refused(self):
        def changed(change, said):
            root = self.root / str(len(list(self.root.iterdir())))
            pack(root)
            change(root / "bundle")
            self.refused(lambda: web.read_bundle(root / "bundle"), said)

        page = "site/index.html"
        changed(lambda at: (at / page).write_bytes(b"<" + DIST["index.html"][1:-1] + b"!"), f"not what the manifest says: {page}")
        changed(lambda at: (at / "site/more.js").write_bytes(b"more"), "do not name the same files.*site/more.js")
        changed(lambda at: (at / page).unlink(), "do not name the same files.*site/index.html")
        changed(lambda at: ((at / page).unlink(), (at / page).symlink_to("/etc/hostname")), f"not a plain file: {page}")
        changed(lambda at: (at / "manifest.json").unlink(), "no manifest.json")
        changed(lambda at: (at / "manifest.json").write_text("[]"), "must name the commit and the files")

    def test_only_the_build_that_was_tried_is_deployed(self):
        tried = pack(self.root)
        bundle = str(self.root / "bundle")
        with mock.patch.object(web, "deploy") as deployed, redirect_stdout(io.StringIO()):
            self.refused(lambda: web.main(["deploy", bundle]), "give the SHA-256 of the manifest that was tried")
            self.refused(lambda: web.main(["deploy", bundle, "--manifest-sha256", "f" * 64]), "not the build that was tried")
            deployed.assert_not_called()
            self.assertEqual(web.main(["deploy", bundle, "--manifest-sha256", tried.manifest_sha256]), 0)
        deployed.assert_called_once_with(tried, dry_run=False)

    def test_the_source_must_run_the_config_that_is_deployed(self):
        template = self.root / "wrangler.jsonc"
        source = copy.deepcopy({key: value for key, value in web.CONFIG.items() if key not in web.ONLY_HERE})
        source |= {"$schema": "x", "main": "src/index.ts"}
        source["assets"]["directory"] = "./dist"

        def check(config):
            template.write_text("// A comment.\n" + json.dumps(config, indent=2), encoding="utf-8")
            web.check_source(template)

        check(source)
        check({**source, "workers_dev": False})
        changes = {
            "name": "another",
            "compatibility_date": "2026-12-01",
            "workers_dev": True,
            "routes": [{"pattern": "monoid.link", "custom_domain": True}, {"pattern": "app.monoid.build", "custom_domain": True}],
            "assets": {"directory": "./dist", "binding": "ASSETS"},
            "services": [],
            "observability": {"enabled": True},
            "vars": {"A": "b"},
        }
        for key, value in changes.items():
            with self.subTest(key=key):
                self.refused(lambda: check({**source, key: value}), re.escape(key))

    def test_the_name_and_the_host_are_no_other_workers(self):
        web.shared.assert_no_collision_with_monoid_cloud(web.CONFIG)

    def deployed(self, bundle, site, **how):
        """What Wrangler was called with: (arguments, config, environment), and what the site was asked before it."""
        calls = []

        def run(args, *, cwd, env):
            config = json.loads(Path(args[args.index("--config") + 1]).read_text(encoding="utf-8"))
            served = web.files_under(Path(config["assets"]["directory"]))
            calls.append((args, config, env, served, Path(config["main"]).read_bytes(), list(site.asked)))
            return ""

        env = {"CLOUDFLARE_API_TOKEN": "token", "CLOUDFLARE_API_KEY": "another", "PATH": "/bin"}
        with mock.patch.object(web.shared, "run_wrangler", side_effect=run), \
                mock.patch.object(web.shared, "cf_account_id", return_value=ACCOUNT), \
                mock.patch.object(web, "get", side_effect=site.get), \
                mock.patch.dict(os.environ, env, clear=True), redirect_stdout(io.StringIO()):
            web.deploy(bundle, **how)
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_a_dry_run_has_no_credentials_and_asks_nobody(self):
        bundle = pack(self.root)
        site = Site(bundle.files)
        args, config, env, served, worker, _ = self.deployed(bundle, site, dry_run=True)
        self.assertIn("--dry-run", args)
        self.assertEqual(env, {"PATH": "/bin"})
        self.assertNotIn("account_id", config)
        self.assertEqual(served, DIST)
        self.assertEqual(worker, WORKER)
        self.assertEqual(site.asked, [])

    def test_the_pinned_wrangler_takes_the_config(self):
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            web.deploy(pack(self.root), dry_run=True)
        for said in ("env.MONOID_LINK_SERVER (monoid-link-server#WebProxyEntrypoint)", "env.ASSETS", "--dry-run: exiting now."):
            self.assertIn(said, stdout.getvalue())
        self.assertNotIn("WARNING", stdout.getvalue())

    def test_a_deployment_asks_the_server_first_and_reads_every_file_back(self):
        bundle = pack(self.root)
        site = Site(bundle.files)
        args, config, env, _, _, asked_before = self.deployed(bundle, site, dry_run=False)
        self.assertNotIn("--dry-run", args)
        self.assertEqual(env, {"PATH": "/bin", "CLOUDFLARE_API_TOKEN": "token", "CLOUDFLARE_ACCOUNT_ID": ACCOUNT})
        expected = {key: value for key, value in web.CONFIG.items() if key != "assets"} | {"account_id": ACCOUNT}
        self.assertEqual({key: value for key, value in config.items() if key not in ("assets", "main")}, expected)
        self.assertEqual(asked_before, [web.SERVER_HEALTH])
        self.assertEqual(set(site.asked), {url for url, _ in site.answers})
        # (a name asked for before it is there is remembered as missing)
        self.assertGreaterEqual(min(at for url, at in site.asked_at.items() if "//monoid.link" in url), web.NAME_SECONDS)

    def test_a_server_that_is_down_stops_the_deployment(self):
        bundle = pack(self.root)
        site = Site(bundle.files, {(web.SERVER_HEALTH, "identity"): (503, {}, b"")})
        with mock.patch.object(web.shared, "run_wrangler") as wrangler:
            with mock.patch.object(web.shared, "cf_account_id", return_value=ACCOUNT), \
                    mock.patch.object(web, "get", side_effect=site.get):
                self.refused(lambda: web.deploy(bundle, dry_run=False), "answered 503.*Nothing was deployed")
            wrangler.assert_not_called()

    def until_right(self, bundle, get):
        with mock.patch.object(web, "get", side_effect=get):
            web.until_right(web.site_checks(bundle.files), seconds=web.READY_SECONDS, now="It is online.")

    def test_each_wrong_answer_of_the_site_is_found(self):
        bundle = pack(self.root)
        self.until_right(bundle, Site(bundle.files).get)
        page, js = f"{web.SITE}/", f"{web.SITE}/{JS}"
        body, headers = DIST["index.html"], web.PAGE_HEADERS
        wrong = {
            "script added": ((page, "identity"), (200, headers, body + b"<script src=//x></script>"), "/ .* not index.html"),
            "old asset": ((js, "identity"), (200, {}, b"old();"), "host.js .* are not assets"),
            "not compressed": ((js, "br"), (200, {}, DIST[JS]), r"host.js \(br\)"),
            "commands": ((f"{web.SITE}/cli/", "identity"), (200, {}, b"#!/bin/sh"), "/cli/ answered 200, not 404"),
            "no server": ((f"{web.SITE}/healthz", "identity"), (404, {}, b""), "/healthz answered 404, not 200"),
            "plain http": (("http://monoid.link/join", "identity"), (200, {}, body), "not to https"),
        }
        for name, value in headers.items():
            sent = {
                "without": {other: headers[other] for other in headers if other != name},
                "longer": {**headers, name: f"{value}; more"},
                "twice": [*headers.items(), (name, value)],
            }
            for how, answered in sent.items():
                wrong[f"{name} {how}"] = ((page, "identity"), (200, answered, body), f"/ has {name}: ")
        for name, (asked, answer, said) in wrong.items():
            with self.subTest(name=name):
                self.refused(lambda: self.until_right(bundle, Site(bundle.files, {asked: answer}).get), f"{said}.*It is online")

    def test_a_new_host_has_five_minutes_in_all(self):
        bundle = pack(self.root)
        site = Site(bundle.files)

        def later(url, encoding="identity"):
            if self.clock["now"] < 290:
                raise OSError("no certificate yet")
            return site.get(url, encoding)

        self.until_right(bundle, later)
        self.assertEqual(self.clock["now"], 290)

        never = OSError("no certificate yet")
        self.refused(lambda: self.until_right(bundle, never), "no certificate yet")
        self.assertEqual(self.clock["now"], 290 + 300)

    def test_the_site_is_right_when_everything_is_right_in_one_go(self):
        bundle = pack(self.root)
        site = Site(bundle.files)
        first, last = web.SITE + web.ANSWERS[0][0], "http://monoid.link/join"

        def spreading(url, encoding="identity"):
            answer = site.get(url, encoding)
            return (404, {}, b"") if url == last and site.asked.count(last) == 1 else answer

        self.until_right(bundle, spreading)
        self.assertEqual((site.asked.count(first), site.asked.count(last)), (2, 2))


if __name__ == "__main__":
    unittest.main()
