#!/usr/bin/env python3
"""Unit and integration tests for `pion/app/scripts/check-android-java.py` and `android-pion.sh` stage-only mode."""
from __future__ import annotations

import atexit
import base64
import functools
import hashlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import zipfile

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check-android-java.py"
STAGE_SCRIPT = SCRIPT_DIR / "android-pion.sh"
SPEC = importlib.util.spec_from_file_location("check_android_java", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


_WARM_JVM_SOURCE = r"""
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;

public final class WarmJvm {
    private static volatile ByteArrayOutputStream activeOut;
    private static volatile ByteArrayOutputStream activeErr;

    private static String b64(byte[] data) {
        return Base64.getEncoder().encodeToString(data);
    }

    private static String dec(String s) {
        return new String(Base64.getDecoder().decode(s), StandardCharsets.UTF_8);
    }

    public static void main(String[] args) throws Exception {
        PrintStream protoOut = System.out;
        PrintStream protoErr = System.err;
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            ByteArrayOutputStream o = activeOut;
            ByteArrayOutputStream e = activeErr;
            if (o != null && o.size() > 0) protoErr.print(o.toString(StandardCharsets.UTF_8));
            if (e != null && e.size() > 0) protoErr.print(e.toString(StandardCharsets.UTF_8));
            protoErr.flush();
        }));
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty()) continue;
            String[] parts = line.split(" ");
            String op = parts[0];
            ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
            ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
            int rc = 0;
            if ("C".equals(op)) {
                if (compiler == null) {
                    errBuf.write("ToolProvider.getSystemJavaCompiler() returned null".getBytes(StandardCharsets.UTF_8));
                    rc = 2;
                } else {
                    String[] cargs = new String[parts.length - 1];
                    for (int i = 1; i < parts.length; i++) cargs[i - 1] = dec(parts[i]);
                    rc = compiler.run(null, outBuf, errBuf, cargs);
                }
            } else if ("R".equals(op) && parts.length == 3) {
                String cp = dec(parts[1]);
                String mainClass = dec(parts[2]);
                String[] entries = cp.split(java.util.regex.Pattern.quote(File.pathSeparator));
                URL[] urls = new URL[entries.length];
                for (int i = 0; i < entries.length; i++) urls[i] = new File(entries[i]).toURI().toURL();
                PrintStream capOut = new PrintStream(outBuf, true, StandardCharsets.UTF_8);
                PrintStream capErr = new PrintStream(errBuf, true, StandardCharsets.UTF_8);
                ClassLoader prevCl = Thread.currentThread().getContextClassLoader();
                activeOut = outBuf;
                activeErr = errBuf;
                System.setOut(capOut);
                System.setErr(capErr);
                try (URLClassLoader cl = new URLClassLoader(urls, WarmJvm.class.getClassLoader())) {
                    Thread.currentThread().setContextClassLoader(cl);
                    Class<?> cls = Class.forName(mainClass, true, cl);
                    Method m = cls.getMethod("main", String[].class);
                    m.invoke(null, (Object) new String[0]);
                } catch (InvocationTargetException e) {
                    Throwable cause = e.getCause() != null ? e.getCause() : e;
                    cause.printStackTrace(capErr);
                    rc = 1;
                } catch (Throwable t) {
                    t.printStackTrace(capErr);
                    rc = 1;
                } finally {
                    capOut.flush();
                    capErr.flush();
                    Thread.currentThread().setContextClassLoader(prevCl);
                    System.setOut(protoOut);
                    System.setErr(protoErr);
                    activeOut = null;
                    activeErr = null;
                }
            } else {
                errBuf.write(("bad command: " + line).getBytes(StandardCharsets.UTF_8));
                rc = 2;
            }
            protoOut.println(rc + " " + b64(outBuf.toByteArray()) + " " + b64(errBuf.toByteArray()));
            protoOut.flush();
        }
    }
}
"""


class _WarmJvm:
    """Single reusable C2 JVM for in-process javac (`ToolProvider`) and isolated `URLClassLoader` test runs."""

    def __init__(self) -> None:
        self._proc: subprocess.Popen[str] | None = None
        self._java: str | None = None
        self._tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._src: Path | None = None

    def _ensure_started(self, java_bin: str) -> subprocess.Popen[str]:
        if self._proc is not None and self._proc.poll() is None and self._java == java_bin:
            return self._proc
        self.close()
        self._tmpdir = tempfile.TemporaryDirectory(prefix="warm-jvm-")
        self._src = Path(self._tmpdir.name) / "WarmJvm.java"
        self._src.write_text(_WARM_JVM_SOURCE, encoding="utf-8")
        # Strip JAVA_TOOL_OPTIONS so test_end_to_end's C1 flag never slows MasterPairTest's RSA loops.
        env = dict(os.environ)
        env.pop("JAVA_TOOL_OPTIONS", None)
        self._proc = subprocess.Popen(
            [java_bin, str(self._src)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self._java = java_bin
        return self._proc

    def _request(self, java_bin: str, op: str, args: list[str]) -> tuple[int, str, str]:
        proc = self._ensure_started(java_bin)
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
        encoded = " ".join(base64.b64encode(a.encode("utf-8")).decode("ascii") for a in args)
        try:
            proc.stdin.write(f"{op} {encoded}\n" if encoded else f"{op}\n")
            proc.stdin.flush()
        except BrokenPipeError:
            resp = ""
        else:
            resp = proc.stdout.readline()
        if not resp:
            err_tail = proc.stderr.read()
            rc = proc.wait(timeout=5)
            self.close()
            return (rc or 1, "", err_tail or f"WarmJvm exited unexpectedly ({rc})")
        parts = resp.rstrip("\r\n").split(" ", 2)
        if len(parts) != 3:
            self.close()
            return (1, "", f"WarmJvm bad response: {resp!r}")
        rc = int(parts[0])
        out = base64.b64decode(parts[1]).decode("utf-8", errors="replace")
        err = base64.b64decode(parts[2]).decode("utf-8", errors="replace")
        return (rc, out, err)

    def compile(self, java_bin: str, args: list[str]) -> tuple[int, str, str]:
        return self._request(java_bin, "C", args)

    def run_main(self, java_bin: str, classpath: str, main_class: str) -> tuple[int, str, str]:
        return self._request(java_bin, "R", [classpath, main_class])

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        self._java = None
        if proc is not None:
            try:
                if proc.stdin is not None:
                    proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
        if self._tmpdir is not None:
            self._tmpdir.cleanup()
            self._tmpdir = None
            self._src = None


_WARM_JVM = _WarmJvm()
atexit.register(_WARM_JVM.close)


def tearDownModule() -> None:
    _WARM_JVM.close()


def _find_jdk_bin(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        cand = Path(java_home) / "bin" / name
        if cand.is_file():
            return str(cand)
    return None


def make_zip_bytes(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def make_mini_app_and_invar(root: Path, lock_content: str) -> tuple[Path, Path]:
    """Create a minimal invar + pion/app tree consumable by real `android-pion.sh`."""
    invar_dir = root / "invar"
    invar_java = invar_dir / "android/app/src/main/java/dev/invar"
    invar_java.mkdir(parents=True)
    (invar_java / "MainActivity.java").write_text(
        "package dev.invar;\n"
        "import androidx.webkit.WebViewCompat;\n"
        "public class MainActivity { public static void init() { WebViewCompat.ping(); int x = R.string.fixture_label; } }\n",
        encoding="utf-8",
    )
    (invar_java / "Delta.java").write_text("package dev.invar;\npublic class Delta {}\n", encoding="utf-8")
    (invar_dir / "android/app/src/main/res/values").mkdir(parents=True)
    (invar_dir / "android/app/src/main/res/values/invar.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="invar_ok">ok</string>'
        '<color name="invar_notice">#FF5F6368</color></resources>\n',
        encoding="utf-8",
    )

    app_dir = root / "app"
    android_dir = app_dir / "android"
    app_java = android_dir / "app/src/main/java/dev/mbui"
    app_java.mkdir(parents=True)
    (app_java / "StillfailApp.java").write_text(
        "package dev.mbui;\npublic class StillfailApp extends android.app.Application { void go() { MainActivity.init(); } }\n",
        encoding="utf-8",
    )
    (app_java / "CoreHost.java").write_text(
        "package dev.mbui;\n"
        "final class CoreHost {\n"
        "  static {\n"
        '    System.loadLibrary("invar_android");\n'
        "  }\n"
        "  static native boolean startAlone(String cloud, boolean beta);\n"
        "  static native boolean startAloneHidden(String cloud, boolean beta);\n"
        "  static native void setHostVisible(boolean visible);\n"
        "  static native void stopAlone();\n"
        "  static native long acquireAlone(String cloud, boolean beta);\n"
        "  static native void releaseAlone(long token);\n"
        "  static native boolean running();\n"
        "}\n",
        encoding="utf-8",
    )
    (android_dir / "delta/dev/mbui").mkdir(parents=True)
    (android_dir / "delta/dev/mbui/Delta.java").write_text(
        "package dev.mbui;\npublic class Delta {}\n", encoding="utf-8"
    )
    (android_dir / "app/proguard-rules.pro").write_text(
        "-keep class dev.mbui.** { *; }\n",
        encoding="utf-8",
    )
    (android_dir / "app/src/main/res/values").mkdir(parents=True)
    (android_dir / "app/src/main/res/values/app.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="app_ok">ok</string>'
        '<color name="invar_notice">#FFE5704A</color></resources>\n',
        encoding="utf-8",
    )
    (android_dir / "app/src/beta/res/values").mkdir(parents=True)
    (android_dir / "app/src/beta/res/values/beta.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="beta_ok">ok</string></resources>\n',
        encoding="utf-8",
    )
    (android_dir / "app/src/main/AndroidManifest.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n'
        '    <application android:name=".StillfailApp" android:label="${appLabel}">\n'
        '        <activity android:name=".MainActivity" android:exported="true">\n'
        '            <intent-filter>\n'
        '                <action android:name="android.intent.action.MAIN" />\n'
        '            </intent-filter>\n'
        '        </activity>\n'
        '        <meta-data android:name="dev.invar.env" android:value="${appEnv}" />\n'
        '    </application>\n'
        '</manifest>\n',
        encoding="utf-8",
    )
    (android_dir / "apk.json").write_text(
        json.dumps(
            {
                "namespace": "dev.mbui",
                "applicationId": "fail.still.test",
                "minSdk": 30,
                "targetSdk": 36,
                "compileSdk": 36,
                "manifest": "app/src/main/AndroidManifest.xml",
                "res": ["app/src/main/res"],
                "lock": "apk.lock",
                "merged": [],
                "strings": {"fixture_label": ["FIXTURE_LABEL_JSON", "label"]},
                "variants": {
                    "beta": {
                        "applicationId": "fail.still.test.beta",
                        "res": ["app/src/beta/res"],
                        "placeholders": {"appLabel": "Test Beta", "appEnv": "STILLFAIL_APP_BETA=1"},
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (android_dir / "apk.lock").write_text(lock_content, encoding="utf-8")
    return app_dir, invar_dir


class CheckAndroidJavaTest(unittest.TestCase):
    def test_link_filters_need_the_default_category(self) -> None:
        app = SCRIPT_DIR.parent / "android/app/src/main/AndroidManifest.xml"
        real = app.read_text(encoding="utf-8")
        default = '<category android:name="android.intent.category.DEFAULT" />'
        at = real.index(default, real.index('android:pathPrefix="/o/"') - 700)
        whole = real[:at], real[at + len(default) :]
        with tempfile.TemporaryDirectory() as td:
            stage = Path(td)

            def check(manifest: str) -> None:
                (stage / "AndroidManifest.xml").write_text(manifest, encoding="utf-8")
                MOD.check_link_filters(stage)

            check(real)
            with self.assertRaisesRegex(MOD.GateError, r"MainActivity: a BROWSABLE .* without .*/o/"):
                check("".join(whole))
            with self.assertRaisesRegex(MOD.GateError, r"intent\.action\.DEFAULT\"/> names an action"):
                check(whole[0] + default.replace("category.DEFAULT", "action.DEFAULT") + whole[1])
            # (beside the right one, the wrong name is refused too)
            with self.assertRaisesRegex(MOD.GateError, "names an action"):
                check(whole[0] + default + default.replace("category.DEFAULT", "action.DEFAULT") + whole[1])

    def test_artifact_path_3_and_4_parts(self) -> None:
        self.assertEqual(
            MOD.artifact_path("androidx.webkit:webkit:1.12.1", "aar"),
            "androidx/webkit/webkit/1.12.1/webkit-1.12.1.aar",
        )
        self.assertEqual(
            MOD.artifact_path("com.facebook.react:hermes-android:0.81.4:release", "aar"),
            "com/facebook/react/hermes-android/0.81.4/hermes-android-0.81.4-release.aar",
        )
        with self.assertRaises(MOD.GateError):
            MOD.artifact_path("bad:coord", "jar")

    def test_read_lock_strips_comments_and_handles_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "apk.lock"
            p.write_text(
                "# header comment\n"
                "\n"
                "androidx.webkit:webkit:1.12.1 aar " + ("a" * 64) + " # inline\n"
                "org.jetbrains.kotlin:kotlin-bom:1.8.0 none\n",
                encoding="utf-8",
            )
            deps = MOD.read_lock(p)
            self.assertEqual(
                deps,
                [
                    ("androidx.webkit:webkit:1.12.1", "aar", "a" * 64),
                    ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                ],
            )

    def test_extract_pruned_aar_drops_jni_and_rejects_zip_slip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            aar = make_zip_bytes(
                {
                    "classes.jar": b"JAR_DATA",
                    "libs/nested.jar": b"NESTED_JAR",
                    "AndroidManifest.xml": b'<manifest package="x.y"/>',
                    "res/values/strings.xml": b"<resources/>",
                    "jni/arm64-v8a/libhuge.so": b"X" * 4096,
                    "proguard.txt": b"-keep class *",
                }
            )
            sha = hashlib.sha256(aar).hexdigest()
            dest = root / "aar" / sha[:24]
            MOD.extract_pruned_aar(aar, dest, sha)
            self.assertEqual((dest / "classes.jar").read_bytes(), b"JAR_DATA")
            self.assertEqual((dest / "libs/nested.jar").read_bytes(), b"NESTED_JAR")
            self.assertTrue((dest / "AndroidManifest.xml").is_file())
            self.assertTrue((dest / "res/values/strings.xml").is_file())
            self.assertFalse((dest / "jni").exists())
            self.assertFalse((dest / "proguard.txt").exists())
            self.assertEqual((dest / ".sha256").read_text(encoding="utf-8").strip(), sha)

            evil = make_zip_bytes({"res/../../escape.txt": b"boom"})
            with self.assertRaises(MOD.GateError):
                MOD.extract_pruned_aar(evil, root / "aar" / "evil", "b" * 64)

    def test_fetch_verify_sha_cache_and_prune(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "repo"
            jar_bytes = b"PK\x03\x04fake-jar"
            jar_sha = hashlib.sha256(jar_bytes).hexdigest()
            aar_bytes = make_zip_bytes(
                {
                    "classes.jar": b"PK\x03\x04inner",
                    "AndroidManifest.xml": b'<manifest package="com.example.lib"/>',
                    "jni/arm64-v8a/libbig.so": b"SO_DATA",
                }
            )
            aar_sha = hashlib.sha256(aar_bytes).hexdigest()

            jar_rel = MOD.artifact_path("com.example:foo:1.0.0", "jar")
            aar_rel = MOD.artifact_path("com.example:bar:2.0.0:release", "aar")
            (repo_dir / jar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / jar_rel).write_bytes(jar_bytes)
            (repo_dir / aar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / aar_rel).write_bytes(aar_bytes)

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    (cache_dir / "jar").mkdir(parents=True, exist_ok=True)
                    stale_jar = cache_dir / "jar" / ("f" * 24 + ".jar")
                    stale_jar.write_bytes(b"stale")
                    (cache_dir / "aar" / ("e" * 24)).mkdir(parents=True, exist_ok=True)

                    deps = [
                        ("com.example:foo:1.0.0", "jar", jar_sha),
                        ("com.example:bar:2.0.0:release", "aar", aar_sha),
                        ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                    ]
                    url = f"http://127.0.0.1:{port}"
                    resolved, dl = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=False, prune_cache=True
                    )
                    self.assertEqual(dl, 2)
                    self.assertEqual(len(resolved), 2)
                    self.assertFalse(stale_jar.exists())
                    self.assertFalse((cache_dir / "aar" / ("e" * 24)).exists())

                    resolved2, dl2 = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=True, prune_cache=False
                    )
                    self.assertEqual(dl2, 0)
                    self.assertEqual(resolved2, resolved)

                    bad_deps = [("com.example:foo:1.0.0", "jar", "0" * 64)]
                    with self.assertRaises(MOD.GateError):
                        MOD.ensure_all_dependencies(
                            bad_deps, cache_dir, (url,), offline=False, prune_cache=False
                        )
                finally:
                    httpd.shutdown()

    def test_real_android_pion_stage_only_pion_and_fail_closed(self) -> None:
        """Exercises real `android-pion.sh` with `ANDROID_PION_STAGE_ONLY=1` (no NDK required)."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = f"androidx.webkit:webkit:1.12.1 aar {'a' * 64}\n"
            app_dir, invar_dir = make_mini_app_and_invar(root, lock)

            # STILLFAIL_CORE=pion stage: the app's Java, R8 rules, manifest and lock, nothing of Hermes's
            out_pion = root / "stage-pion"
            cfg_pion = MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, out_pion, "pion", "beta")
            self.assertEqual(cfg_pion["namespace"], "dev.invar")
            self.assertIn("STILLFAIL_CORE=pion", cfg_pion["//"])
            pion_core = (out_pion / "java/dev/mbui/CoreHost.java").read_text(encoding="utf-8")
            self.assertIn("import dev.invar.*;", pion_core)
            self.assertIn('System.loadLibrary("invar_android");', pion_core)
            self.assertIn("static native boolean startAlone(String cloud, boolean beta);", pion_core)
            self.assertIn("static native boolean startAloneHidden(String cloud, boolean beta);", pion_core)
            self.assertIn("static native void setHostVisible(boolean visible);", pion_core)
            pion_man = (out_pion / "AndroidManifest.xml").read_text(encoding="utf-8")
            self.assertIn('android:name="dev.mbui.StillfailApp"', pion_man)
            self.assertIn('android:name="dev.invar.MainActivity"', pion_man)
            self.assertIn('<activity-alias android:name="dev.mbui.MainActivity"', pion_man)
            self.assertIn('android:name="dev.invar.env"', pion_man)
            pion_lock = (out_pion / cfg_pion["lock"]).read_text(encoding="utf-8")
            self.assertIn("androidx.webkit", pion_lock)
            MOD.check_zero_facebook(out_pion, cfg_pion)
            # (the gate refuses a staged source, rule or lock line naming Hermes's Java)
            (out_pion / "java/dev/mbui/CoreHost.java").write_text(
                pion_core.replace("final class CoreHost {", "final class CoreHost { static { NativeLoader.init(null); }"),
                encoding="utf-8",
            )
            with self.assertRaises(MOD.GateError):
                MOD.check_zero_facebook(out_pion, cfg_pion)
            (out_pion / "java/dev/mbui/CoreHost.java").write_text(pion_core, encoding="utf-8")
            with (out_pion / "proguard-rules.pro").open("a", encoding="utf-8") as f:
                f.write("-keep class com.facebook.jni.** { *; }\n")
            with self.assertRaises(MOD.GateError):
                MOD.check_zero_facebook(out_pion, cfg_pion)

            # (the system's recognizer, which SpeechCapture looks for, is queried; a manifest without it refused)
            MOD.check_queries(out_pion, cfg_pion)
            man_path = out_pion / "AndroidManifest.xml"
            man_text = man_path.read_text(encoding="utf-8")
            man_path.write_text(man_text.replace('android:name="android.speech.RecognitionService"', 'android:name="x"'), encoding="utf-8")
            sc = out_pion / "java/dev/mbui/SpeechCapture.java"
            if not sc.is_file():
                sc.write_text("package dev.mbui;\nfinal class SpeechCapture { android.speech.SpeechRecognizer r; }\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.check_queries(out_pion, cfg_pion)
            man_path.write_text(man_text, encoding="utf-8")

            # (any other core is refused by android-pion.sh itself: ts and dual are gone)
            for core in ("ts", "dual", "hermes"):
                with self.assertRaises(MOD.GateError):
                    MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / f"stage-{core}", core, "beta")

            # Hermes's Java in the app's sources, R8 rules or lock fails closed in real android-pion.sh
            core_src = app_dir / "android/app/src/main/java/dev/mbui/CoreHost.java"
            good_core = core_src.read_text(encoding="utf-8")
            core_src.write_text(good_core.replace('System.loadLibrary("invar_android");', 'System.loadLibrary("fbjni");'),
                                encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-java", "pion", "beta")
            core_src.write_text(good_core, encoding="utf-8")
            rules = app_dir / "android/app/proguard-rules.pro"
            good_rules = rules.read_text(encoding="utf-8")
            rules.write_text(good_rules + "-keep class com.facebook.jni.** { *; }\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-rules", "pion", "beta")
            rules.write_text(good_rules, encoding="utf-8")
            lock_file = app_dir / "android/apk.lock"
            lock_file.write_text(lock + f"com.facebook.fbjni:fbjni:0.7.0 aar {'b' * 64}\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-lock", "pion", "beta")
            lock_file.write_text(lock, encoding="utf-8")

            # Delta.java mismatch must fail closed in real android-pion.sh
            (app_dir / "android/delta/dev/mbui/Delta.java").write_text(
                "package dev.mbui;\npublic class Delta { int x; }\n", encoding="utf-8"
            )
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-delta", "pion", "beta")

    def test_restored_main_activity_drops_consumed_taps_before_invar(self) -> None:
        """Android restores the original launch Intent. Invar reads it immediately after super.onCreate."""
        app = SCRIPT_DIR.parent / "android/app/src/main/java/dev/mbui/StillfailApp.java"
        source = app.read_text(encoding="utf-8")
        created = source.split("void onActivityCreated(Activity a, Bundle saved)", 1)[1].split("@Override", 1)[0]
        self.assertIn("if (saved == null || a.getClass() != MainActivity.class) return;", created)
        self.assertIn("intent.removeExtra(Notices.OPENS);", created)
        self.assertIn("Intent.ACTION_VIEW.equals(intent.getAction())", created)
        self.assertIn('"https".equals(intent.getScheme())', created)
        self.assertIn('"http".equals(intent.getScheme())', created)
        self.assertIn("intent.setData(null);", created)

    def test_real_android_background_start_ahead_uses_hidden(self) -> None:
        """Guards StillfailApp IMPORTANCE_FOREGROUND and AdbShare against non-hidden startAhead."""
        java_dir = Path(__file__).resolve().parent.parent / "android/app/src/main/java/dev/mbui"
        app_java = (java_dir / "StillfailApp.java").read_text(encoding="utf-8")
        adb_java = (java_dir / "AdbShare.java").read_text(encoding="utf-8")

        self.assertIn(
            "if (me.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) startAheadHidden(this);",
            app_java,
        )
        self.assertNotIn("startAhead(this);", app_java)
        self.assertIn("StillfailApp.startAheadHidden(c);", adb_java)
        self.assertNotIn("StillfailApp.startAhead(", adb_java)

        # Every non-declaration, non-wrapper call to startAhead( in StillfailApp must be gated on MainActivity.
        for line in app_java.splitlines():
            s = line.strip()
            if "startAhead(" not in s:
                continue
            if (
                s.startswith("static void startAhead(")
                or s.startswith("private static void startAhead(")
                or s in ("startAhead(c, false);", "startAhead(c, true);", "if (a instanceof MainActivity) startAhead(a);")
            ):
                continue
            self.fail(f"Unexpected non-hidden startAhead call in StillfailApp.java: {s}")

    def test_app_colours_override_the_name_invar_reads(self) -> None:
        """The app's notification colour is given under the name Invar's host reads (R.color.invar_notice), over
        Invar's grey, from the app's own resources as apk.json lists them; one under another name fails."""
        app = Path(__file__).resolve().parent.parent
        cfg_app = json.loads((app / "android" / "apk.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            (stage / "res-invar" / "values").mkdir(parents=True)
            (stage / "res-invar" / "values" / "notices.xml").write_text(
                '<resources>\n    <color name="invar_notice">#FF5F6368</color>\n</resources>\n', encoding="utf-8"
            )
            res = ["res-invar", *(os.path.relpath(app / "android" / r, stage) for r in cfg_app["res"])]
            cfg = {"res": res}
            MOD.check_app_colours(stage, cfg, {})
            last = [MOD.res_colours((stage / r).resolve()).get("invar_notice") for r in res]
            self.assertEqual([v for v in last if v][-1], "#FFE5704A")

            (stage / "app-old" / "values").mkdir(parents=True)
            (stage / "app-old" / "values" / "notices.xml").write_text(
                '<resources>\n    <color name="app_notice">#FFE5704A</color>\n</resources>\n', encoding="utf-8"
            )
            with self.assertRaisesRegex(MOD.GateError, "invar_notice: none of the app's resources gives it"):
                MOD.check_app_colours(stage, {"res": ["res-invar", "app-old"]}, {})

    def test_finalize_manifest_placeholders_activity_alias_and_merged_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            man = (
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n'
                '    <application android:name="dev.mbui.StillfailApp" android:label="${appLabel}">\n'
                '        <activity-alias android:name=".LegacyAlias" android:targetActivity="dev.invar.MainActivity" />\n'
                '    </application>\n'
                '</manifest>\n'
            )
            bad_aar = root / "bad_aar"
            bad_aar.mkdir()
            (bad_aar / "AndroidManifest.xml").write_text(
                '<manifest package="com.unmerged"><application><service android:name=".Sneaky"/></application></manifest>',
                encoding="utf-8",
            )
            variant = {"placeholders": {"appLabel": "Test"}, "debuggable": True}
            with self.assertRaises(MOD.GateError):
                MOD.finalize_manifest(
                    man, {"namespace": "dev.invar", "merged": ["androidx.core:core:"]}, variant, "fail.still.dev",
                    [("com.unmerged:lib:1.0", bad_aar)],
                )

            final = MOD.finalize_manifest(
                man, {"namespace": "dev.invar", "merged": ["com.unmerged:"]}, variant, "fail.still.dev",
                [("com.unmerged:lib:1.0", bad_aar)],
            )
            self.assertIn('package="fail.still.dev"', final)
            self.assertIn('android:name="dev.invar.LegacyAlias"', final)
            self.assertIn('android:debuggable="true"', final)
            self.assertNotIn("xmlns:tools", final)

    def test_parse_host_from_real_pion_lock(self) -> None:
        lock = SCRIPT_DIR.parent / "pion.lock"
        loc = MOD.parse_host_from_pion_lock(lock)
        self.assertIsNotNone(loc)
        rev, subdir = loc
        self.assertRegex(rev, r"^[0-9a-f]{40}$")
        self.assertIn("host", subdir)

    def test_end_to_end_aapt2_javac_positive_and_missing_dep_negative(self) -> None:
        """When Android SDK + javac are present (enforced on Linux CI), verify real android-pion.sh
        + aapt2 + javac passes for pion on variant=beta and fails when androidx.webkit is dropped."""
        if os.environ.get("STILLFAIL_SKIP_ANDROID_JAVA_E2E") == "1":
            self.skipTest("STILLFAIL_SKIP_ANDROID_JAVA_E2E=1 (no Android Java inputs changed)")
        try:
            _android_jar, aapt2_bin, javac_bin = MOD.find_sdk_tools(None, "36")
        except MOD.GateError:
            if os.environ.get("CI") == "true" and sys.platform == "linux":
                raise
            self.skipTest("Android compileSdk 36 + aapt2 + javac not installed on this host")

        # Each javac exits after a handful of sources. Limit HotSpot compilation
        # to its first tier with SerialGC for the real javac CLI call only.
        java_bin = _find_jdk_bin("java") or str(javac_bin.resolve().parent / "java")
        release = javac_bin.resolve().parents[1] / "release"
        if release.is_file() and 'JVM_VARIANT="Hotspot"' in release.read_text(encoding="utf-8"):
            options = os.environ.get("JAVA_TOOL_OPTIONS", "")
            env = patch.dict(os.environ, JAVA_TOOL_OPTIONS=f"{options} -XX:TieredStopAtLevel=1 -XX:+UseSerialGC")
            env.start()
            self.addCleanup(env.stop)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dep_src = root / "dep-src"
            (dep_src / "androidx/webkit").mkdir(parents=True)
            (dep_src / "androidx/webkit/WebViewCompat.java").write_text(
                "package androidx.webkit;\npublic class WebViewCompat { public static void ping() {} }\n",
                encoding="utf-8",
            )

            def compile_to_jar(srcs: list[Path], out_jar: Path) -> bytes:
                cls_dir = root / f"cls-{out_jar.stem}"
                cls_dir.mkdir(parents=True, exist_ok=True)
                rc_c, out_c, err_c = _WARM_JVM.compile(
                    java_bin, ["-source", "17", "-target", "17", "-d", str(cls_dir), *(str(s) for s in srcs)]
                )
                self.assertEqual(rc_c, 0, out_c + err_c)
                entries: dict[str, bytes] = {}
                for cf in sorted(cls_dir.rglob("*.class")):
                    entries[str(cf.relative_to(cls_dir))] = cf.read_bytes()
                data = make_zip_bytes(entries)
                out_jar.write_bytes(data)
                return data

            webkit_jar = compile_to_jar([dep_src / "androidx/webkit/WebViewCompat.java"], root / "webkit.jar")
            webkit_aar = make_zip_bytes(
                {
                    "classes.jar": webkit_jar,
                    "AndroidManifest.xml": b'<manifest package="androidx.webkit"/>',
                    "jni/arm64-v8a/libunused.so": b"UNUSED",
                }
            )
            webkit_sha = hashlib.sha256(webkit_aar).hexdigest()

            repo_dir = root / "repo"
            for coord, ext, payload in (
                ("androidx.webkit:webkit:1.12.1", "aar", webkit_aar),
            ):
                p = repo_dir / MOD.artifact_path(coord, ext)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(payload)

            lock_full = f"androidx.webkit:webkit:1.12.1 aar {webkit_sha}\n"
            app_dir, invar_dir = make_mini_app_and_invar(root, lock_full)
            lock_file = app_dir / "android/apk.lock"

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    pos_work = root / "work-pos"
                    repo_url = f"http://127.0.0.1:{port}"
                    rc = MOD.main(
                        [
                            "--app-dir", str(app_dir),
                            "--invar-dir", str(invar_dir),
                            "--cache-dir", str(cache_dir),
                            "--work-dir", str(pos_work),
                            "--repo-url", repo_url,
                            "--core", "pion",
                            "--variant", "beta",
                        ]
                    )
                    self.assertEqual(rc, 0)

                    # Negative proof: drop androidx.webkit from apk.lock -> run_gate's lock->classpath->javac must fail!
                    # Reuse the positive run's staged dir and compiled/linked aapt2 outputs so we don't pay for a
                    # second android-pion.sh + aapt2 compile/link pass (apk.lock deps do not affect R.java).
                    staged_cfg = json.loads((pos_work / "stage-pion" / "apk.json").read_text(encoding="utf-8"))
                    orig_run_checked = MOD.run_checked

                    def skip_aapt2_link(cmd: list[str], what: str, env: dict[str, str] | None = None) -> None:
                        if cmd and cmd[0] == str(aapt2_bin):
                            return
                        if cmd and cmd[0] == str(javac_bin):
                            rc_j, out_j, err_j = _WARM_JVM.compile(java_bin, cmd[1:])
                            if rc_j != 0:
                                detail = (out_j + "\n" + err_j).strip()
                                raise MOD.GateError(f"{what} failed (exit {rc_j}):\n{detail}")
                            return
                        orig_run_checked(cmd, what, env=env)

                    lock_file.write_text("", encoding="utf-8")
                    with (
                        patch.object(MOD, "stage_via_android_pion", return_value=staged_cfg),
                        patch.object(MOD, "compile_res_dirs", return_value=None),
                        patch.object(MOD, "run_checked", side_effect=skip_aapt2_link),
                        self.assertRaises(MOD.GateError) as ctx,
                    ):
                        MOD.run_gate(
                            MOD.argparse.Namespace(
                                app_dir=str(app_dir),
                                invar_dir=str(invar_dir),
                                cache_dir=str(cache_dir),
                                work_dir=str(pos_work),
                                sdk_dir=None,
                                core="pion",
                                variant="beta",
                                offline=True,
                                prune_cache=False,
                                repo_url=[repo_url],
                            )
                        )
                    self.assertIn("androidx.webkit", str(ctx.exception))
                finally:
                    httpd.shutdown()


class PlainJvmTest(unittest.TestCase):
    """The app's plain Java, run off a phone: each class with its own test's `main`."""

    def run_jvm(
        self, name: str, *, source_name: str | None = None, javac_args: tuple[str, ...] = (),
    ) -> None:
        javac = _find_jdk_bin("javac")
        java = _find_jdk_bin("java")
        if not javac or not java:
            if os.environ.get("CI"):
                self.fail(f"javac/java required in CI for {name}Test")
            self.skipTest("javac/java not available")
        app_root = SCRIPT_DIR.parent
        src = app_root / f"android/app/src/main/java/dev/mbui/{source_name or name}.java"
        test_src = app_root / f"android/test/{name}Test.java"
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "classes"
            out.mkdir()
            if name == "SpeechCapture":
                # Compile the same lifecycle against the test's Android stand-ins and event sink.
                source = src.read_text(encoding="utf-8")
                source = "\n".join(line for line in source.splitlines() if not line.startswith(
                    ("import android.", "import dev.invar.", "import org.json.")
                ))
                src = Path(td) / src.name
                src.write_text(source.replace(
                    "static native void said(byte[] json, byte[] pcm);",
                    "static void said(byte[] json, byte[] pcm) { SpeechCaptureTest.said(json); }",
                ), encoding="utf-8")
            rc_c, out_c, err_c = _WARM_JVM.compile(
                java, ["-source", "17", "-target", "17", *javac_args, "-d", str(out), str(src), str(test_src)]
            )
            self.assertEqual(rc_c, 0, out_c + err_c)
            rc_r, out_r, err_r = _WARM_JVM.run_main(java, str(out), f"dev.mbui.{name}Test")
            self.assertEqual(rc_r, 0, out_r + err_r)
            self.assertIn(f"{name}Test: ok", out_r)

    def test_speech_capture_jvm_suite(self) -> None:
        self.run_jvm("SpeechCapture")

    def test_master_pair_jvm_suite(self) -> None:
        self.run_jvm("MasterPair")

    def test_handover_peers_jvm_suite(self) -> None:
        self.run_jvm("HandoverPeers")

    def test_live_watch_text_jvm_suite(self) -> None:
        # Only javac needs org.json. The text checks build the snapshot directly.
        try:
            android_jar, _, _ = MOD.find_sdk_tools(None, "36")
        except MOD.GateError as exc:
            if os.environ.get("CI") == "true" and sys.platform == "linux":
                raise
            self.skipTest(str(exc))
        self.run_jvm(
            "LiveWatchText", source_name="LiveWatchSnapshot",
            javac_args=("-encoding", "UTF-8", "-cp", str(android_jar)),
        )


if __name__ == "__main__":
    unittest.main()
