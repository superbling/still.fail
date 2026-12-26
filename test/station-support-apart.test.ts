// scripts/station-support-apart.ts: the Node station is gone, nothing is put back in its place, and no code here
// imports from there, reads it or puts a path into it together.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { HISTORY, into, wrongs } from "../scripts/station-support-apart.ts";

const root = resolve(import.meta.dirname, "..");
/// Its place, put together here: this file is one of those looked at.
const GONE = ["station", "src"].join("/");
const MAIN = `${GONE}/main.ts`;
const says = (place: string, path = MAIN) => `${place}: names ${path}, which went with the Node station`;

const put = (dir: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
};

/// What is wrong in a repository of these files.
function of(files: Record<string, string>, then?: (git: (...args: string[]) => void, dir: string) => void): string[] {
  const dir = mkdtempSync(join(tmpdir(), "station-gone-"));
  try {
    const git = (...args: string[]) => { execFileSync("git", args, { cwd: dir, stdio: "ignore" }); };
    git("init", "-q");
    put(dir, { "a.ts": "export {};\n", ...files });
    git("add", "-A");
    then?.(git, dir);
    return wrongs(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/// The paths into it that `text` names, as the text of `file`.
const paths = (text: string, file = "station/test/a.test.ts") => into(file, text).map(({ path }) => path);

test("this repository has no Node station, and nothing in it goes back to one", () => assert.deepEqual(wrongs(root), []));

test("nothing is put back in its place, committed or left over", () => {
  assert.deepEqual(of({ [MAIN]: "export {};\n", [`${GONE}/AGENTS.md`]: "Rules.\n" }),
    [`${GONE}/AGENTS.md: the Node station is gone: nothing goes back there`, `${MAIN}: the Node station is gone: nothing goes back there`]);
  assert.deepEqual(of({}, (_git, dir) => put(dir, { [MAIN]: "export {};\n" })), [`${GONE}: still there: take away what is left of the Node station`], "no commit has it");
  assert.deepEqual(of({ "station/srcs/a.ts": "", [`pion/${MAIN}`]: "", "station/test/src/a.ts": "" }), [], "a name like it, elsewhere");
});

test("an import from there is found, of every kind, in every file of JavaScript or TypeScript", () => {
  const lines = (main: string) => [
    `import { a } from "${main}";`, `import type { A } from '${main}';`, `export * from "${main}";`, `import "${main}";`,
    `await import("${main}");`, `require("${main}");`, `new URL("${main}", import.meta.url);`, `await import(\`${main}\`);`,
    `import {\n  a,\n} from\n  "${main}";`, `import "${main}?fresh";`, `import(/*webpackIgnore: true*/ "${main}");`,
    `import /* a ** b */ "${main}";`, `new // why\nURL("${main}", import.meta.url);`, `require.resolve("${main}");`,
    `import.meta.resolve("${main}");`, `type A = typeof import("${main}");`, `pathToFileURL(join(root, "${MAIN}")).href;`,
  ];
  const main = `../${MAIN}`;
  for (const file of ["test/x.ts", "web/x.tsx", "web/x.jsx", "cloud/x.mjs", "e2e/x.mts", "scripts/x.cts", "bin/x.cjs"]) for (const line of lines(main)) assert.deepEqual(paths(line, file), [MAIN], `${file}: ${line}`);
  for (const line of lines(`./${MAIN}`)) assert.deepEqual(paths(line, "x.js"), [MAIN], line);
  assert.deepEqual(of({ "test/x.ts": `\nimport {\n  a,\n} from "${main}";\n`, "web/deep/y.tsx": `import "../../${MAIN}"; require("../../${GONE}");\n` }),
    [says("test/x.ts:4"), says("web/deep/y.tsx:1"), says("web/deep/y.tsx:1", GONE)], "each at its line, two on one");
  // From beside a file of the station's, which names no `station/`.
  for (const line of [`import "../${"src"}/main.ts";`, `const { a } = await import('../${"src"}/main.ts');`, `new URL(\`../${"src"}/main.ts\`, import.meta.url);`]) {
    assert.deepEqual(paths(line), [MAIN], line);
    assert.deepEqual(paths(line, "station/test/support/vault/a.ts"), [], `${line}: another directory's`);
    assert.deepEqual(paths(line, "web/test/a.ts"), [], `${line}: another tree's`);
  }
  assert.deepEqual(paths(`import "../../../${"src"}/vault/plain.ts";`, "station/test/support/vault/x.ts"), [`${GONE}/vault/plain.ts`]);
});

test("an import put together is found from beside its file, as far as the text says it", () => {
  const src = "src";
  for (const line of [
    `await import("../station/" + "${src}/main.ts");`, `new URL("../station/"+"${src}/main.ts", import.meta.url);`, `require("../station/" + "${src}/main.ts");`,
    `require.resolve("../" + "station/${src}/main.ts");`, `import.meta.resolve("../station" + "/${src}/main.ts");`, `const up = "..";\nawait import(\`\${up}/station/${src}/main.ts\`);`,
    `await import(base + "/station/" + "${src}/main.ts");`, `new URL("../station/" + "${src}/main.ts", base);`,
    `await import("..\\\\station\\\\${src}\\\\main.ts");`, `import "../station/./${src}/main.ts";`, `import "../station/test/../${src}/main.ts";`, `mock.module("../station/" + "${src}/main.ts", {});`,
  ]) assert.deepEqual(paths(line, "test/x.ts"), [MAIN], line);
  assert.deepEqual(paths(`const one = "../station/";\nconst two = one + "${src}/main.ts";\nawait import(two);`, "test/x.ts"), [MAIN, MAIN], "the constant and what loads it");
  for (const line of [`const p = "../../";\nawait import(p + "${src}/main.ts");`, `const p="../../"; await import(p+"${src}/main.ts")`, `new URL("${src}/main.ts", new URL("../..", import.meta.url));`]) {
    assert.deepEqual(paths(line, "station/test/support/x.ts"), [MAIN], line);
    assert.deepEqual(paths(line, "web/test/support/x.ts"), [], `${line}: another tree's`);
  }
});

test("a path into it is found whole or put together, through the constants that say it", () => {
  const src = "src";
  for (const line of [
    `readFileSync("../${src}/main.ts");`, `fs.readFileSync("${src}/main.ts", "utf8");`, `await readFile("./${src}/main.ts");`,
    `readFileSync(join(root, "station", "${src}", "main.ts"));`, `join(root, "station", "${src}", "main.ts");`,
    `path.resolve("station", "${src}", "main.ts");`, `readFileSync(resolve(import.meta.dirname, "..", "${src}", "main.ts"));`,
    `join(__dirname, "../${src}/main.ts");`, `readFileSync(join(import.meta.dirname, "../..", "station") + "/${src}/main.ts");`,
    `readFileSync(\`\${import.meta.dirname}/../${src}/main.ts\`);`, `createReadStream(join(dirname(import.meta.dirname), "${src}", "main.ts"));`,
    `const up = fileURLToPath(new URL("..", import.meta.url));\nreadFileSync(join(up, "${src}", "main.ts"));`,
    `read("${MAIN}");`, `read(\`\${root}/${MAIN}\`);`, `const files = [\n  '${MAIN}',\n];`, `const own = { "${MAIN}": 1 };`,
  ]) assert.deepEqual(paths(line), [MAIN], line);
  assert.deepEqual(paths(`const station = join(import.meta.dirname, "..");\nconst from = resolve(station, "${src}");\nreadFileSync(join(from, "main.ts"));`), [GONE, MAIN]);
  assert.deepEqual(paths(`const dir = join(import.meta.dirname, "..", "${src}")\nconst b = readFileSync(\`\${dir}/main.ts\`)`), [GONE, MAIN], "a line's end ends it, with no semicolon");
  assert.deepEqual(paths(`readdirSync(join(root, "station", "${src}", name));`), [GONE], "one of it, whichever");
  // Outside station/: from the root and from beside the file, and not from where station/'s own tests run.
  for (const line of [`readFileSync("${MAIN}");`, `join(root, "station", "${src}", "main.ts");`, `readFileSync(new URL("../../${MAIN}", import.meta.url));`, `join(import.meta.dirname, "../../station", "${src}/main.ts");`,
    `readFileSync("station/./${src}/main.ts");`, `readFileSync("./station//${src}/main.ts");`, `readFileSync("station\\\\${src}\\\\main.ts");`, `spawn("node", ["station/" + "${src}/main.ts"]);`,
    `const dir = "station/" + "${src}";\nreadFileSync(dir + "/main.ts");`, `join(root, "..", "station", "${src}", "main.ts");`]) {
    if (line.startsWith("const dir")) { assert.deepEqual(paths(line, "pion/rules/a.test.ts"), [GONE, MAIN], line); continue; }
    assert.deepEqual(paths(line, "pion/rules/a.test.ts"), [MAIN], line);
  }
  assert.deepEqual(paths(`readFileSync("${src}/main.ts"); // the station's`, "web/test/a.ts"), []);
});

test("a path into it is found beside what the text does not say, in a choice, an option, and as Windows writes it", () => {
  const rest = `${"src"}/main.ts`;
  for (const line of [
    `readFileSync(join(a, b) + "/${MAIN}");`, `readFileSync(\`\${join(a, b)}/${MAIN}\`);`, `const dir = \`\${a}/\${b}\`;\nread(join(dir, "station", "${rest}"));`, `new URL(a + "/${MAIN}", b);`,
    `readFileSync(a ? "${MAIN}" : "b");`, `readFileSync(a ?? "${MAIN}");`, `readFileSync((a ? "${MAIN}" : "b") + "");`, `readFileSync(["${MAIN}"][0]);`, `new URL("a", b ? "${MAIN}" : "c");`,
    `spawn("node", ["--import=" + "${MAIN}"]);`, `spawn("node", [\`--import=\${a}/${MAIN}\`]);`, `execSync("node " + "${MAIN}");`, `import("file://" + a + "/${MAIN}");`, `new URL("${MAIN}", "file:///a/");`,
    `readFileSync(String.raw\`station\\${rest.replace("/", "\\")}\`);`, `join(a, String.raw\`..\\station\`, "${rest}");`, `read("C:\\\\" + "station\\\\${rest.replace("/", "\\\\")}");`,
  ]) assert.deepEqual(paths(line, "test/x.ts"), [MAIN], line);
  assert.deepEqual(paths(`readFileSync(\`${GONE}/\${a}\` + "/b.ts");`, "test/x.ts"), [`${GONE}/`]);
});

test("a URL of another server is none, nor is a name that only begins as its does", () => {
  for (const line of [
    `new URL("${MAIN}", "https://example.test/");`, `new URL("../${MAIN}", "https://example.test/a/");`, `const at = "https://example.test/";\nnew URL("${MAIN}", at);`,
    `new URL("${MAIN}", new URL("https://example.test/"));`, `new URL("https://example.test/${MAIN}", import.meta.url);`, `fetch("https://example.test/" + "${MAIN}");`,
    `const at = "https://example.test";\nfetch(\`\${at}/${MAIN}\`);`, `fetch(\`https://\${host}/${MAIN}\`);`,
    `readFileSync("${GONE}" + "2/main.ts");`, `const a = b + "/${GONE}" + "2/main.ts";`, `const n = 2;\nconst m = "2";\nreadFileSync(\`${GONE}\${m}/main.ts\`);`, `new URL("${GONE}" + "2/main.ts", base);`,
    `readFileSync(join(root, "pion", "${MAIN}"));`, `join("pion", "${GONE}", "main.ts");`,
  ]) assert.deepEqual(paths(line, "test/x.ts"), [], line);
  assert.deepEqual(paths(`fetch(\`https://\${read("${MAIN}")}/a\`);`, "test/x.ts"), [MAIN], "what is read for one is");
});

test("what only says its name is let be, and so is what is another's", () => {
  for (const text of [
    `// readFileSync("${MAIN}")\n`, `/* import "../${MAIN}" */\n`, `/** as \`${MAIN}\` did */\n`, `test("as ${MAIN} did", () => {});\n`,
    `assert.ok(a, "the station (${MAIN})");`, `const about = \`${MAIN} and\nthe Pion one\`;`, `/^${GONE.replace("/", "\\/")}\\//.test(file);`,
    `readFileSync(join(root, "pion", "${"src"}", "main.pion"));`, `readFileSync(join(import.meta.dirname, "${"src"}/a.ts"));`,
    `["station", "${"src"}"].join("/");`, `readFileSync("/${"src"}/main.ts");`, `writeFileSync(join(dir, "${"src"}", "a.ts"), "");`,
    `import "../../pion/station/packages/a/${"src"}/a.ts";`, `resolve(path: "${"src"}/a.ts"): void {}`,
    `const up = "../${"src"}s";\nconst f = (up: string): string => readFileSync(join(up, "${"src"}/a.ts"));`,
  ]) assert.deepEqual(paths(text), [], text);
  // Another directory's `station`, whose path ends alike: from the root, from beside the file, put together.
  for (const text of [`await import("../pion/${MAIN}");`, `import "../pion/${MAIN}";`, `readFileSync("pion/${MAIN}");`, `join(root, "pion", "station", "${"src"}", "main.ts");`, `read(\`\${root}/pion/${MAIN}\`);`, `new URL("../pion/" + "${MAIN}", import.meta.url);`]) {
    assert.deepEqual(paths(text, "test/x.ts"), [], text);
  }
  for (const text of [`import "../${MAIN}";`, `await import("../station/" + "${"src"}/main.ts");`, `new URL("../${MAIN}", import.meta.url);`, `readFileSync(join(import.meta.dirname, "../${MAIN}"));`]) {
    assert.deepEqual(paths(text, "pion/app/x.ts"), [], `${text}: pion/station's`);
  }
});

test("what a string, a regular expression, a comment or a type holds misleads no reading of what follows", () => {
  for (const before of [
    `const a = /["'\`(]/.test(b) ? 1 : 2;`, `if (a) /[/"]\\//.exec(b);`, `const a = (b + c) / d; const e = f[0] / 2; // it's`, `return /\`/;`,
    "const a = `x ${b ? `(${c[\"}\"]}` : '`'} \\` ${/[}`]/.source}`;", `/* it's ( */ const a = '\\'(';`, `const a: Map<string, () => void> = new Map<string, () => void>();`,
    `const a = <T,>(b: T): b is T => b as unknown === (c satisfies D);`, `class A<B> { #a = 1; get b(): string { return \`\${this.#a}\`; } }`,
  ]) assert.deepEqual(paths(`${before}\nreadFileSync("../${"src"}/main.ts");\n`), [MAIN], before);
});

test("of another language, a string that is such a path is found, and of a shell or a list each mention", () => {
  for (const [file, line] of [
    ["pion/a/src/a_test.pion", `let s = read_text(w, "${MAIN}")?`], ["client/a.rs", `const A: &str = include_str!("../../${MAIN}");`],
    ["scripts/a.py", `open(ROOT + '/${MAIN}')`], ["station/test/a.json", `{ "file": "${MAIN}" }`], ["client/a.c", `#include "../${MAIN}"`],
    ["scripts/a.sh", `node ${MAIN} "$@"`], ["scripts/b.sh", `cp "$root/${MAIN}" .`], [".github/workflows/a.yml", `      - ${MAIN}`],
    ["bin/stillfail", `exec node ${MAIN}`], ["scripts/a.allow", `${MAIN}\tsome words`], ["e2e/a.patch", `+++ b/${MAIN}`], ["station/Dockerfile", `COPY ${MAIN} /app`],
  ] as const) assert.deepEqual(of({ [file]: `\n${line}\n` }), [says(`${file}:2`)], file);
  assert.deepEqual(of({ ".github/workflows/a.yml": `paths:\n  - "${GONE}/**"\n  - /${GONE}/\n` }),
    [says(".github/workflows/a.yml:2", `${GONE}/**`), says(".github/workflows/a.yml:3", `${GONE}/`)]);
  assert.deepEqual(of({
    "pion/a/src/a.pion": `// The rows as \`${MAIN}\` makes them.\ntest "as ${MAIN} says" { }\n`, "scripts/a.sh": `# as ${MAIN} did\necho a # ${MAIN}\n`,
    "scripts/a.py": `"""As \`${MAIN}\` does."""\n`, "station/test/a.json": `{ "about": "${MAIN} and the Pion one" }\n`, "docs/a.md": `See ${MAIN}.\n`,
    "scripts/b.sh": `ls ${GONE}s my-${GONE} ${GONE}-x\n`,
  }), [], "its name in a comment, a title, other words");
});

test("of another language, a comment is passed over and a path is read whole, from the root or from beside its file", () => {
  const src = "src";
  for (const [file, line] of [
    ["pion/a/src/a.pion", `// read_file("../${MAIN}")`], ["pion/a/src/a.pion", `/* read_file("${MAIN}")\n   "${MAIN}" */ let q = '"'`], ["client/a.rs", `fn f<'a>(s: &'a str) {} // include_str!("../${MAIN}")`],
    ["scripts/a.py", `x = 1  # open("${MAIN}")`], ["scripts/a.py", `"""Reads '${MAIN}'."""`], ["web/a.html", `<!-- <script src="${MAIN}"> -->`], ["pion/a.toml", `# path = "${MAIN}"`],
    ["test/a.pion", `read_file("../pion/${MAIN}")`], ["scripts/a.py", `open("pion/${MAIN}")`], ["client/a.rs", `include_str!("../pion/station/${src}/lib.rs")`], ["station/test/a.json", `{ "file": "${src}/main.ts" }`],
    ["scripts/a.sh", `node "$root/pion/${MAIN}" pion/${MAIN} ../pion/${MAIN}`], ["station/native/a/Cargo.toml", `path = "${src}/lib.rs"`], ["scripts/a.sh", `cp a/${src} "$station/${src}"`],
  ] as const) assert.deepEqual(paths(line, file), [], `${file}: ${line}`);
  for (const [file, line, path = MAIN] of [
    ["pion/a/src/a.pion", `let u = "https://a.test" // b\nread_file("${MAIN}")`], ["pion/a/src/a.pion", `let q = '"' let s = read_file("../../../${MAIN}")`], ["client/a.rs", `r#"${MAIN}"#`],
    ["client/shell/a.rs", `concat!(env!("CARGO_MANIFEST_DIR"), "/../../${MAIN}")`], ["scripts/a.py", `open('station\\\\${src}\\\\main.ts')`], ["pion/a/src/a.pion", `let j = "{\\"file\\": \\"${MAIN}\\"}"`],
    ["station/tsconfig.json", `{ "include": ["${src}", "test"] }`, GONE], ["station/package.json", `{ "main": "./${src}/main.ts" }`], ["station/docker/Dockerfile", `COPY ../${src} /app`, GONE],
    ["scripts/a.sh", `cd pion && node ../${MAIN}`], ["scripts/a.sh", `rm -rf "\${root}/station/./${src}/main.ts"`], ["scripts/a.ps1", `node $env:ROOT\\station\\${src}\\main.ts`],
  ] as const) assert.deepEqual(paths(line, file), [path], `${file}: ${line}`);
  assert.deepEqual(of({ "station/tsconfig.json": `{ "include": ["${src}"] }\n`, "a.pion": `read_file("station/./${src}/main.ts")\n` }), [says("a.pion:1"), says("station/tsconfig.json:1", GONE)], "each is looked at");
});

test("what names paths of the history still does, and nothing else in its file is let be", () => {
  for (const [file, { paths: named }] of Object.entries(HISTORY)) {
    const text = readFileSync(join(root, file), "utf8");
    const found = into(file, text);
    for (const path of named) assert.ok(found.some((one) => one.plain && one.path === path), `${file}: take ${path} out of HISTORY`);
    assert.deepEqual(of({ [file]: text }), []);
    const lines = text.split("\n").length;
    for (const more of [...named.map((path) => `import "../${path}";`), `readFileSync("${named[0]}");`, `await import("../station/" + "${"src"}/x.ts");`, `partsOf(["${MAIN}"]);`]) {
      assert.deepEqual(of({ [file]: `${text}${more}\n` }).map((line) => line.split(": names ")[0]), [`${file}:${lines}`], more);
    }
  }
});

test("it runs, and finds what is wrong, where no package is installed: check.sh runs it before any is", () => {
  // (out of the repository, whose node_modules Node would find above)
  const dir = mkdtempSync(join(tmpdir(), "station-gone-bare-"));
  try {
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(root, "scripts/station-support-apart.ts"), join(dir, "scripts/station-support-apart.ts"));
    // (one that is read as code)
    put(dir, { "station/test/a.test.ts": `readFileSync(join(root, "pion", "${"src"}", "a.pion"));\n` });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const { NODE_PATH: _, NODE_OPTIONS: __, ...env } = process.env;
    const run = () => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [join(dir, "scripts/station-support-apart.ts")], { cwd: dir, env, encoding: "utf8" });
      return { status, stdout, stderr };
    };
    assert.notEqual(spawnSync(process.execPath, ["-e", 'require("typescript")'], { cwd: dir, env }).status, 0, "no package is found from there");
    assert.deepEqual(run(), { status: 0, stdout: "", stderr: "" });
    put(dir, { "station/test/a.test.ts": `readFileSync(join(root, "station", "${"src"}", "main.ts"));\nawait import("../" + "${"src"}/main.ts");\n` });
    assert.deepEqual(run(), { status: 1, stdout: `${says("station/test/a.test.ts:1")}\n${says("station/test/a.test.ts:2")}\n`, stderr: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checkout that left files out is refused and not passed", () => {
  const bad = { "test/x.ts": `import "../${MAIN}";\n`, "docs/a.md": "Words.\n", "docs/a.sh": ":\n" };
  assert.deepEqual(of(bad), [says("test/x.ts:1")]);
  assert.deepEqual(of(bad, (git) => git("sparse-checkout", "set", "--no-cone", "/*", "!/test/")), ["test/x.ts: not checked out (1 such files): run this on a whole checkout"]);
  assert.deepEqual(of(bad, (git) => git("sparse-checkout", "set", "--no-cone", "/*", "!/docs/a.md")), [says("test/x.ts:1")], "words alone");
});

test("check.sh runs it for every change, in plan or in check-linux", () => {
  const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const at = check.search(/\n  if \[ \$full = 1 \]; then\n    step --inline "[^"]+" index node scripts\/station-support-apart\.ts\n  fi\n/);
  assert.ok(at > 0, "an inline step of its own, whatever changed");
  const ts = check.indexOf("\nif part ts; then\n");
  assert.ok(ts > 0 && ts < at && at < check.indexOf("\nfi\n", ts), "in the ts part, which plan runs on the whole tree when check-linux does not");
});
