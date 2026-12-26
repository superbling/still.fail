// scripts/i18n-words.ts: .tsx/.jsx read by TypeScript's parser (JSX text, attributes, `{/* non-ui: … */}`, what only
// looks like a comment), the same lines as the hand lexer where both read a file, .pion strings and raw lines, and each
// target's list held apart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
// @ts-expect-error: the generators' own reading is plain JavaScript
import { PACKAGES } from "../pion/app/scripts/word-tables.mjs";
import { BRAND_RULE, carriedBlank, CARRIED_PACKED, CARRIED_TABLE_FILES, CARRIED_WEB, decodeUnicodeEscapes, listOf, literalsOf, literalsOfC, literalsOfPion, literalsOfRust, literalsOfSwift, literalsOfTsx, resolveBase, run, TARGETS } from "../scripts/i18n-words.ts";

function initTempGit(dir: string) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  return git;
}

test("a JSX closing tag's slash is no regular expression: what follows is read as it is (admin/workspace.tsx)", () => {
  const src = [
    "const dd = <dd>{w.creator ? <Link className={css.link} to={`${PATH.users}/${encodeURIComponent(w.creator.id)}`}>{w.creator.title}</Link> : t(\"gone\")} · <Time /></dd>;",
    "",
    "/** Emails as typed. */",
    "const emailsIn = (text: string) => text.split(/[\\s,，;；]+/).filter(Boolean);",
    "const other = \"后面\";",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["/[\\s,，;；]+/", "后面"]);
});

test("JSX text and attributes are literals: one line each, trimmed", () => {
  assert.deepEqual(literalsOfTsx(`const a = <button>保存</button>;`), ["保存"]);
  assert.deepEqual(literalsOfTsx(`const a = <p title="标题" aria-label='标签'>ok</p>;`), ["标题", "标签"]);
  const multiline = ["const a = (", "  <p>", "    第一行", "    second line", "    第三行 {count} 个", "  </p>", ");"].join("\n");
  // (the text after `{count}` is JSX text of its own, on the same line)
  assert.deepEqual(literalsOfTsx(multiline), ["第一行", "第三行", "个"]);
  // (JSX text is not unescaped: `中` there is six characters people read as they are)
  assert.deepEqual(literalsOfTsx(`const a = <p>\\u4e2d</p>;`), []);
});

test("{/* non-ui: … */} and // non-ui: … exempt as in .ts: standalone the next line, trailing the literal just before", () => {
  const src = [
    "const a = (",
    "  <div>",
    "    {/* non-ui: a sample of what a person typed */}",
    "    <code>示例</code>",
    "    <b title=\"标题\">名字</b>{/* non-ui: the name alone */}",
    "    {/* non-ui: */}",
    "    <i>空理由</i>",
    "  </div>",
    ");",
    "const x = [\"前\", \"后\"]; // non-ui: only the last",
    "// non-ui: an input matcher",
    "const y = /^新对话$/;",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["标题", "空理由", "前"]);
});

test("what only looks like a comment, in a string or JSX text, marks nothing", () => {
  const src = [
    "const a = \"{/* non-ui: fake */}中\";",
    "const b = \"// non-ui: fake 中\";",
    "const c = <p title=\"标题\">// non-ui: fake</p>;",
    "const d = <p>说明 // non-ui: fake</p>;",
    "const e = `模板 // non-ui: fake`;",
  ].join("\n");
  assert.deepEqual(literalsOfTsx(src), ["{/* non-ui: fake */}中", "// non-ui: fake 中", "标题", "说明 // non-ui: fake", "模板 // non-ui: fake"]);
});

test("templates: escapes kept as written, `${…}` written `${}` on the line it opened on, nested ones on their own", () => {
  const src = ["const a = `\\u4e2d ${x}`;", "const b = `第一 ${", "  cond ? \"内\" : `嵌${y}套`", "} 尾巴", "第二\\", "续`;"].join("\n");
  assert.deepEqual(literalsOfTsx(src).sort(), ["\\u4e2d ${}", "第一 ${} 尾巴", "第二\\", "续", "内", "嵌${}套"].sort());
  assert.deepEqual(literalsOfTsx(src).sort(), literalsOf(src).sort());
});

test("where both read a file (no JSX, no `<T>` casts), the parser finds the lines the hand lexer does", () => {
  const sources = [
    ["// 中文注释", "/* 多行\n中文注释 */", 'const a = "hello";', 'const b = "中文";', "const c = '日本語';", "const d = `line one\n    line with 한국어\n    line three`;", "const e = /测试/g;", '// CR-only comment\rconst f = "行尾";'].join("\n"),
    `export default /默认/;
     async function f(x: string, cond: boolean, obj: { return: number }, xs: AsyncIterable<string>) {
       const n = (1 + 2) / 3; // "除号后注释一"
       const m = obj.return / 2; // "除号后注释二"
       if (cond) /条件/.test(x);
       for await (const item of xs) /异步/.test(item);
       switch (x) { case /分支/ as unknown as string: break; }
       return typeof /类型/ === "object";
     }`,
    [`const a = "\\u4e2d\\u6587";`, `const b = "\\u{20000}";`, `const d = "\\\\u4e2d";`, `const e = "𠮷";`, `const j = "「」";`, `const o = "hello … → · — “”";`].join("\n"),
    `const ok1 = "待处理"; // non-ui: agent prompt
     // non-ui: input matcher
     const ok2 = /^新对话$/;
     const bad1 = "未标记";
     const bad2 = "空理由"; // non-ui:
     const bad4 = "同行前字面量", ok3 = "同行后字面量"; // non-ui: only ok3
     const tpl = \`line1
\${
  // non-ui: inner ok
  "内嵌已标"
}
外层未标\`;`,
    'const a = "hello\\\r\n中文";\r\nconst b = `ok ${`内嵌`} done`;\r\n',
  ];
  for (const src of sources) assert.deepEqual(literalsOfTsx(src).sort(), literalsOf(src).sort(), src);
});

test(".pion: strings, raw lines and char literals are literals; comments and doc comments are not", () => {
  const src = [
    "/// 文档注释 \"引号\"",
    "// 注释",
    'let a = "中文"',
    "let q = '\"' // a char literal opens no string",
    'let b = "说 \\"引用\\" 完"',
    'let e = "\\u{4e2d}"',
    'let f = "\\\\u4e2d"',
    "let r =",
    "  #| 原样一行 \"不闭合",
    "  #|ascii only",
    'let g = "hello // 不是注释"',
    'let c = \'中\'',
    "let d = '\\u{4e2d}'",
    "let k = '\\''",
  ].join("\n");
  assert.deepEqual(literalsOfPion(src), ["中文", '说 \\"引用\\" 完', "\\u{4e2d}", ' 原样一行 "不闭合', "hello // 不是注释", "中", "\\u{4e2d}"]);
});

test(".pion: an interpolation's strings are its own, and // non-ui: marks as in .ts", () => {
  const src = [
    'let a = "外 \\{f("内", \'}\')} 尾"',
    'let b = "\\{g("ok")} 后"',
    'let ok1 = "待处理" // non-ui: an input matcher',
    "// non-ui: data kept on disk",
    'let ok2 = "已存"',
    'let bad1 = "未标记"',
    'let bad2 = "空理由" // non-ui:',
    'let pair = ("同行前", "同行后") // non-ui: only the last',
    "/// non-ui: a doc comment marks too",
    'let ok3 = "文档标"',
    "let ch = '字' // non-ui: a char literal too",
  ].join("\n");
  assert.deepEqual(literalsOfPion(src).sort(), ["外 \\{} 尾", "内", "\\{} 后", "未标记", "空理由", "同行前"].sort());
});

test(".pion: a run of #| lines is one literal a standalone mark covers whole; what follows #| is the string's, // too", () => {
  const src = [
    "// non-ui: an agent's instructions",
    "let told =",
    "  #| 第一行",
    "  #| second",
    "",
    "  #| 隔了空行的另一段",
    "// non-ui: the next line only",
    "let x = 1",
    "let y =",
    "  #| 尾巴 // non-ui: is the string's words",
    "  #| 续行",
    "let z = #| 同行原样",
  ].join("\n");
  // (the mark before `let told =` is two lines above the run: it covers `let told`'s line, not the run)
  assert.deepEqual(literalsOfPion(src), [" 第一行", " 隔了空行的另一段", " 尾巴 // non-ui: is the string's words", " 续行", " 同行原样"]);
  const marked = ["let told =", "  // non-ui: an agent's instructions", "  #| 第一行", "  #| 第二行", "  #| 第三行", "let after = \"之后\""].join("\n");
  assert.deepEqual(literalsOfPion(marked), ["之后"]);
});

test(".pion: CRLF and CR line ends end strings, raw lines and comments where LF does", () => {
  const lf = ['let a = "甲"', "// non-ui: kept", 'let b = "乙"', "let r =", "  #| 丙", "  #| 丁", 'let c = \'戊\'', 'let d = "己" // non-ui: matched'].join("\n");
  const want = literalsOfPion(lf);
  assert.deepEqual(want, ["甲", " 丙", " 丁", "戊"]);
  assert.deepEqual(literalsOfPion(lf.replace(/\n/g, "\r\n")), want);
  assert.deepEqual(literalsOfPion(lf.replace(/\n/g, "\r")), want);
});

test("the Pion targets read what ships: not tests, generated catalogs or the gate driver", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-pion-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  try {
    mkdirSync(join(dir, "scripts"));
    write("pion/client-core/packages/views/src/a.pion", 'let a = "甲"\n');
    write("pion/client-core/packages/views/src/a_test.pion", 'let t = "测试"\n');
    write("pion/client-core/packages/i18n/src/catalog_gen.pion", 'let c = "目录"\n');
    // (only the catalog scripts/gen-pion-i18n.mjs writes: a file of that name elsewhere ships)
    write("pion/client-core/packages/views/src/catalog_gen.pion", 'let g = "丙"\n');
    write("pion/client-core/packages/core_gate/src/main.pion", 'let p = "对拍"\n');
    write("pion/client-core/packages/views/bench/b.pion", 'let b = "基准"\n');
    write("pion/station-main/packages/station_ops/src/i18n_catalog.pion", 'let c = "目录"\n');
    write("pion/station-main/packages/station_ops/src/i18n_catalog_more.pion", 'let c = "目录"\n');
    write("pion/station-main/packages/station_ops/src/ops.pion", 'let s = "乙"\n');
    write("pion/station-main/packages/station_ops/src/ops_test.pion", 'let t = "测试"\n');
    // (the station host: not a package's tests, an e2e or integration harness, nor a build cache, at any depth)
    write("pion/station-host/host_main/src/h.pion", 'let h = "丁"\n');
    write("pion/station-host/host_main/src/h_test.pion", 'let t = "测试"\n');
    write("pion/station-host/tests/x.pion", 'let x = "测试"\n');
    write("pion/station-host/e2e/y.pion", 'let y = "测试"\n');
    write("pion/station-host/host_vault/tests/src/z.pion", 'let z = "测试"\n');
    write("pion/station-host/host_mesh/integration/src/w.pion", 'let w = "测试"\n');
    write("pion/station-host/host_main/.pion-cache/c.pion", 'let c = "测试"\n');
    assert.equal(run(["--target", "pion-core", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station-host", "--init"], dir).code, 0);
    assert.deepEqual(listOf(readFileSync(join(dir, TARGETS["pion-core"]!.list), "utf8")), [
      'pion/client-core/packages/views/src/a.pion: "甲"',
      'pion/client-core/packages/views/src/catalog_gen.pion: "丙"',
    ]);
    assert.deepEqual(listOf(readFileSync(join(dir, TARGETS["pion-station"]!.list), "utf8")), ['pion/station-main/packages/station_ops/src/ops.pion: "乙"']);
    assert.deepEqual(listOf(readFileSync(join(dir, TARGETS["pion-station-host"]!.list), "utf8")), ['pion/station-host/host_main/src/h.pion: "丁"']);
    write("pion/station-host/host_main/src/h.pion", 'let h = "丁"\nlet n = "新"\n');
    const addedHost = run(["--target", "pion-station-host"], dir);
    assert.equal(addedHost.code, 1);
    assert.match(addedHost.stderr, /^pion-station-host words: 1 problem/);
    assert.match(addedHost.stderr, /host_main\/src\/h\.pion: "新"\n {4}a person's words go through host_upkeep::Words/);
    write("pion/client-core/packages/views/src/a.pion", 'let a = "甲"\nlet n = "新"\n');
    const added = run(["--target", "pion-core"], dir);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /^pion-core words: 1 problem/);
    assert.match(added.stderr, /views\/src\/a\.pion: "新"\n {4}a person's words go through i18n::tr\(/);
    assert.match(added.stderr, /a run of #\| raw lines takes it standalone on the line before the run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion-app and pion-ui read what ships, blank what gen-carried writes, and check the rest as before", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-app-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const app = "pion/app/packages/";
  try {
    mkdirSync(join(dir, "scripts"));
    write(`${app}sfpages/src/a.pion`, 'let a = "甲"\n');
    write(`${app}sfpages/src/a_test.pion`, 'let t = "测试"\n');
    // (what no shipped build links, and a fixture mode's made-up data)
    write(`${app}sffixture/src/f.pion`, 'let f = "夹具"\n');
    write(`${app}sfstorybook/src/s.pion`, 'let s = "故事"\n');
    write(`${app}app_state/src/x.pion`, 'let x = "状态"\n');
    write(`${app}settings/src/fixture.pion`, 'let f = "夹具"\n');
    write(`${app}settings/src/rigs_fixture.pion`, 'let f = "夹具"\n');
    write(`${app}settings/src/usage_real.pion`, 'let f = "夹具"\n');
    write(
      `${app}sfbase/src/00_init_order.pion`,
      [
        'pub let read_only_words : String = "只读"',
        "pub let page_js : String =",
        "#|// 中文注释",
        "// non-ui: test that line numbers survive the blanking",
        'let after : String = "之后"',
        'let tail : String = "尾巴"',
        "",
      ].join("\n"),
    );
    // (the web blocks are skipped in sfbase's 00_init_order alone, a packed table in both packages' words_tables alone)
    write(`${app}sfbase/src/words_tables.pion`, ["let words_keys : String =", '"a.b\\u{1e}" +', '""', "let zh_packed : String =", '"中文\\u{1e}" +', '""', ""].join("\n"));
    write(`${app}settings/src/words_tables.pion`, ["let zh_packed : String =", '"中文\\u{1e}" +', '""', "pub let viz_css : String =", "#|中文", ""].join("\n"));
    write(`${app}sfpages/src/00_init_order.pion`, ["let zh_packed : String =", '"中文\\u{1e}" +', '""', ""].join("\n"));
    // (a packed table in any other file is read, as the shape of one gen-carried does not write is)
    write(`${app}sfbase/src/broken.pion`, 'let ja_packed : String =\n"日\\u{1e}" +\nlet x = 1\n');
    write("pion/ui/packages/sf/src/default_words.pion", 'let d = "默认"\n');
    write("pion/ui/packages/sf/src/b.pion", 'let b = "乙"\n');

    write(TARGETS["pion-app"]!.list, TARGETS["pion-app"]!.header);
    write(TARGETS["pion-ui"]!.list, TARGETS["pion-ui"]!.header);
    const found = run(["--target", "pion-app"], dir);
    assert.equal(found.code, 1);
    const said = [...found.stderr.matchAll(/^\s*(\S+\.pion): (".*")$/gm)].map((m) => `${m[1]}: ${m[2]}`);
    assert.deepEqual(said, [
      `${app}settings/src/words_tables.pion: "中文"`,
      `${app}sfbase/src/00_init_order.pion: "只读"`,
      `${app}sfbase/src/00_init_order.pion: "尾巴"`,
      `${app}sfbase/src/broken.pion: "日\\\\u{1e}"`,
      `${app}sfpages/src/00_init_order.pion: "中文\\\\u{1e}"`,
      `${app}sfpages/src/a.pion: "甲"`,
    ].sort());
    assert.match(found.stderr, /sf::t\("…"\)/);
    rmSync(join(dir, TARGETS["pion-app"]!.list));
    assert.equal(run(["--target", "pion-app", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-app"], dir).code, 0);

    const ui = run(["--target", "pion-ui"], dir);
    assert.equal(ui.code, 1);
    assert.match(ui.stderr, /pion\/ui\/packages\/sf\/src\/b\.pion: "乙"/);
    assert.doesNotMatch(ui.stderr, /默认/);
    assert.match(ui.stderr, /scripts\/pion-ui-words\.allow/);
    rmSync(join(dir, TARGETS["pion-ui"]!.list));
    assert.equal(run(["--target", "pion-ui", "--init"], dir).code, 0);
    assert.deepEqual(listOf(readFileSync(join(dir, "scripts/pion-ui-words.allow"), "utf8")), ['pion/ui/packages/sf/src/b.pion: "乙"']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion-tui reads each package's src, not words_gen.pion, demo_data.pion, app_core's demo.pion nor the demo package", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-tui-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const pk = "pion/tui/packages/";
  try {
    mkdirSync(join(dir, "scripts"));
    write(`${pk}surfaces/src/a.pion`, 'let s = "界面"\n');
    write(`${pk}tui_words/src/words_gen.pion`, 'let w = "生成"\n');
    write(`${pk}workbench/src/demo_data.pion`, 'let d = "演示"\n');
    write(`${pk}app_core/src/demo.pion`, 'let d = "样例"\n');
    write(`${pk}surfaces/src/a_test.pion`, 'let t = "测试"\n');
    write(`${pk}tui_host/test/t.pion`, 'let t = "测试"\n');
    write(`${pk}demo/src/main.pion`, 'let m = "宽度"\n');
    // (only tui_words' own words_gen.pion is left out, not a file of the same name in another package)
    write(`${pk}surfaces/src/words_gen.pion`, 'let x = "同名"\n');
    write(TARGETS["pion-tui"]!.list, TARGETS["pion-tui"]!.header);
    const found = run(["--target", "pion-tui"], dir);
    assert.equal(found.code, 1);
    const said = [...found.stderr.matchAll(/^\s*(\S+\.pion): (".*")$/gm)].map((m) => `${m[1]}: ${m[2]}`).sort();
    assert.deepEqual(said, [`${pk}surfaces/src/a.pion: "界面"`, `${pk}surfaces/src/words_gen.pion: "同名"`].sort());
    assert.match(found.stderr, /scripts\/pion-tui-words\.allow/);
    write(`${pk}surfaces/src/a.pion`, 'let s = tr("tui.ui.x")\n');
    rmSync(join(dir, `${pk}surfaces/src/words_gen.pion`));
    assert.equal(run(["--target", "pion-tui"], dir).code, 0);
    assert.equal(readFileSync(join(dir, TARGETS["pion-tui"]!.list), "utf8"), TARGETS["pion-tui"]!.header);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken packed table is read, so the tables' shape and gen-carried's cannot part unseen", () => {
  const head = (n: string) => `let ${n} : String =`;
  const source = [head("ja_packed"), '"日\\u{1e}" +', "let x = 1", ""].join("\n");
  assert.equal(carriedBlank(CARRIED_TABLE_FILES[0]!, source), source);
  const whole = [head("ja_packed"), '"日\\u{1e}" +', '""', 'let y = "后"', ""].join("\n");
  assert.equal(carriedBlank(CARRIED_TABLE_FILES[0]!, whole), ['""', '""', '""', 'let y = "后"', ""].join("\n"));
  assert.equal(carriedBlank("sfpages/src/00_init_order.pion", whole), whole);
});

test("the gate's skipped shapes are what gen-carried.mjs writes", () => {
  const gen = readFileSync(join(import.meta.dirname, "..", "pion/app/scripts/gen-carried.mjs"), "utf8");
  const section = (name: string) => new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];?`).exec(gen)?.[1] ?? assert.fail(`no ${name}`);
  const langs = [...section("LANGS").matchAll(/\["(\w+)",/g)].map((m) => `${m[1]}_packed`);
  assert.deepEqual(langs, CARRIED_PACKED);
  assert.deepEqual(PACKAGES.map((p: string) => `${p.replace("packages/", "")}/src/words_tables.pion`), CARRIED_TABLE_FILES);
  const web = [...section("WEB").matchAll(/\["(\w+)",/g)].map((m) => m[1]!);
  assert.deepEqual([...web, ...[...gen.matchAll(/block\("(\w+)"/g)].map((m) => m[1]!).filter((n) => !web.includes(n))], CARRIED_WEB);
});

test("pion-app leaves out the packages no shipped build links: the complement of stillfail_host's and stillfail_web's dependency closure", () => {
  const packages = join(import.meta.dirname, "..", "pion/app/packages");
  const all = readdirSync(packages, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(packages, e.name, "pion.toml"))).map((e) => e.name);
  // (a package's [dependencies]: `path = "../x"` of the app's own, or the workspace's member of that name)
  const needs = (name: string) => {
    const dependencies = /^\[dependencies\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(readFileSync(join(packages, name, "pion.toml"), "utf8"))?.[1] ?? "";
    const out: string[] = [];
    for (const line of dependencies.split("\n")) {
      const dep = /^(\w+)\s*=\s*(.*)$/.exec(line);
      if (dep === null) continue;
      const path = /path = "\.\.\/(\w+)"/.exec(dep[2]!)?.[1];
      if (path !== undefined) out.push(path);
      else if (/workspace = true/.test(dep[2]!) && all.includes(dep[1]!)) out.push(dep[1]!);
    }
    return out;
  };
  const shipped = new Set<string>();
  const visit = (name: string) => {
    if (shipped.has(name)) return;
    shipped.add(name);
    needs(name).forEach(visit);
  };
  ["stillfail_host", "stillfail_web"].forEach(visit);
  assert.deepEqual(all.filter((n) => !shipped.has(n)).sort(), [...TARGETS["pion-app"]!.excludeDirs].sort());
});

test("each target reads its own files to its own list: --init, an empty list, --all, --update, --base", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-run-"));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  try {
    const git = initTempGit(dir);
    mkdirSync(join(dir, "scripts"));
    write("shared/c.ts", 'export const c = "甲";\nexport const d = "丙";\n');
    write("shared/sh.ts", 'export const sh = "己";\n');
    write("web/src/ok.tsx", 'export const ok = <b title={t("k")}>{t("words")}</b>;\n// non-ui: input matcher\nexport const m = /[，；]/;\n');
    // (built code, a test and a declaration are not read)
    write("web/src/core/iroh-pkg/built.js", 'export const built = "构建";\n');
    write("web/src/page.test.tsx", "export const t = <p>测试</p>;\n");
    write("web/src/types.d.ts", 'declare const d: "声明";\n');
    write("pion/client-core/packages/views/src/v.pion", 'let v = "戊"\n');
    write("pion/station-main/packages/station_ops/src/o.pion", "let o = 1\n");
    write("pion/station-host/host_main/src/h.pion", "let h = 1\n");
    write("pion/app/packages/sfpages/src/p.pion", "let p = 1\n");
    write("pion/ui/packages/sf/src/u.pion", "let u = 1\n");
    write("pion/tui/packages/surfaces/src/a.pion", "let t = 1\n");

    // A target's list missing fails cleanly; --init names one list.
    assert.equal(run(["--target", "shared"], dir).code, 1);
    assert.equal(run(["--all", "--init"], dir).code, 1);
    assert.equal(run(["--target", "shared", "--init"], dir).code, 0);
    assert.equal(run(["--target", "web", "--init"], dir).code, 0);
    assert.equal(run(["--target", "web", "--init"], dir).code, 1, "the list is there: it only falls");
    assert.equal(run(["--target", "pion-core", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-station-host", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-app", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-ui", "--init"], dir).code, 0);
    assert.equal(run(["--target", "pion-tui", "--init"], dir).code, 0);
    assert.equal(run(["--target", "brand", "--init"], dir).code, 0);
    assert.equal(read("scripts/pion-tui-words.allow"), TARGETS["pion-tui"]!.header, "the TUI's list is empty: its words are in the catalog");
    assert.deepEqual(listOf(read("scripts/shared-words.allow")), ['shared/c.ts: "丙"', 'shared/c.ts: "甲"', 'shared/sh.ts: "己"']);
    // An empty list is its header alone: no line after it.
    assert.equal(read("scripts/web-words.allow"), TARGETS.web!.header);

    git("add", "-A");
    git("commit", "-m", "init");
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 0);
    assert.equal(run(["--all", "HEAD..HEAD"], dir).code, 0);

    // A new literal on the web fails there, and listing it anew fails against the base.
    write("web/src/page.tsx", "export const p = <p>新的</p>;\n");
    const added = run(["--target", "web", "--base", "HEAD"], dir);
    assert.equal(added.code, 1);
    assert.match(added.stderr, /^web words: 1 problem/);
    assert.match(added.stderr, /web\/src\/page\.tsx: "新的"/);
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 1);
    assert.equal(run(["--target", "shared", "--base", "HEAD"], dir).code, 0, "the shared list is shared's alone");
    write("scripts/web-words.allow", TARGETS.web!.header + 'web/src/page.tsx: "新的"\n');
    const anew = run(["--target", "web", "--base", "HEAD"], dir);
    assert.equal(anew.code, 1);
    assert.match(anew.stderr, /is listed anew in scripts\/web-words\.allow: it only falls/);
    write("scripts/web-words.allow", TARGETS.web!.header);
    rmSync(join(dir, "web/src/page.tsx"));

    // A literal gone from shared fails until --update takes it out of the list, which never adds.
    write("shared/c.ts", 'export const c = "甲";\nexport const e = "丁";\n');
    const gone = run(["--target", "shared"], dir);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /"丙"\n {4}is in scripts\/shared-words\.allow and not in the code any more: take it out \(node scripts\/i18n-words\.ts --target shared --update\)/);
    assert.match(gone.stderr, /"丁"\n {4}a person's words go through the catalog/);
    const updated = run(["--all", "--update"], dir);
    assert.equal(updated.code, 1, "--update takes out, never adds");
    assert.deepEqual(listOf(read("scripts/shared-words.allow")), ['shared/c.ts: "甲"', 'shared/sh.ts: "己"']);
    write("shared/c.ts", 'export const c = "甲";\n');
    assert.equal(run(["--all", "--update"], dir).code, 0);
    assert.equal(run(["--all", "--base", "HEAD"], dir).code, 0);

    // A run names a target, or all of them; an unknown one is refused.
    assert.match(run([], dir).stderr, /name a target with --target, or --all/);
    assert.match(run(["--update"], dir).stderr, /name a target with --target, or --all/);
    assert.equal(run(["--target", "nope"], dir).code, 1);
    assert.equal(run(["--target", "toString"], dir).code, 1);
    assert.equal(run(["--target"], dir).code, 1);
    assert.equal(run(["--all", "--target", "web"], dir).code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the product's name: held where it stands alone, not in a host, a path or an address, nor with a // brand: reason", () => {
  const src = [
    'let a = "Sign in to still.fail"',
    'let b = "still.fail Helper"',
    'let c = "https://app.still.fail/x"',
    'let d = "noreply@still.fail"',
    'let e = "still.failure"',
    'let f = "still.fail 的卡片。"',
    'let g = "Ask still.fail."',
    'let h = "still.fail" // brand: a wire value',
    "// brand: what agents are told",
    'let i = "in still.fail chats"',
    'let j = "still.fail" // non-ui: another rule\'s mark',
    "// still.fail in a comment",
    'let k = "中文"',
    'let l = [run("still"), run("."), run("fail")]',
    'let m = "still on its way"',
    'let n = "still.fail: Sign in"',
    'let o = "ws://still.fail:8443"',
    'let p = "[still.fail] stopped"',
  ].join("\n");
  assert.deepEqual(literalsOfPion(src, BRAND_RULE), ["Sign in to still.fail", "still.fail Helper", "still.fail 的卡片。", "Ask still.fail.", "still.fail", "still", "still.fail: Sign in", "[still.fail] stopped"]);
  assert.deepEqual(literalsOf("const a = `${x} in still.fail`; const b = 'still.fail'; // brand: a wire value", BRAND_RULE), ["${} in still.fail"]);
});

test("the product's name in C, Objective-C and Java: strings alone, whatever is before them", () => {
  const src = [
    '  reg_str(k, L"Publisher", L"still.fail");',
    '  NSString *n = @"still.fail Helper"; // still.fail\'s "own" app',
    '  /* "still.fail" */ char c = \'"\'; f("a \\" still.fail");',
    '  g("still.fail"); // brand: a thread\'s name',
    "  // brand: the certificate's",
    '  h("still.fail");',
    '  i("https://app.still.fail/x");',
  ].join("\n");
  assert.deepEqual(literalsOfC(src, BRAND_RULE), ["still.fail", "still.fail Helper", 'a \\" still.fail']);
});

test("the product's name in Swift and Rust: within what a string says, past a lifetime, not in the file's tests", () => {
  const swift = [
    '  let a = "\\(on ? "still.fail" : name(1)) Helper" // still.fail',
    "  let b = \"it's still.fail\"",
    '  let c = "x"; let d = "still.fail"',
    '  let e = """',
    '    Say "hi"',
    "    Open still.fail",
    '    """',
    "  // brand: a key",
    '  let f = "still.fail"',
  ].join("\n");
  assert.deepEqual(literalsOfSwift(swift, BRAND_RULE), ['\\(on ? "still.fail" : name(1)) Helper', "it's still.fail", "still.fail", "    Open still.fail"]);
  const rust = [
    "fn f<'a>(x: &'a str) -> &'a str { g('\"', '\\'', '\\u{1}'); \"still.fail\" }",
    'const P: &str = r"C:\\x\\"; const Q: &str = "still.fail Screen";',
    'const R: &str = r#"a "still.fail" b"#;',
    'const S: &str = "still.fail"; // brand: a key',
    "#[cfg(test)]",
    "mod tests {",
    '    const T: &str = "still.fail";',
    "}",
    'fn after() -> &\'static str { "still.fail after" }',
  ].join("\n");
  assert.deepEqual(literalsOfRust(rust, BRAND_RULE), ["still.fail", "still.fail Screen", 'a "still.fail" b', "still.fail after"]);
  const modules = [
    "#[cfg(test)]",
    "mod none {}",
    "fn f() {",
    '    println!("still.fail f");',
    "}",
    "#[cfg(test)]",
    'mod some { const A: &str = "still.fail }"; /* } */ const B: char = \'}\'; fn g() { h("still.fail") } }',
    'fn i() { j("still.fail i") }',
  ].join("\n");
  assert.deepEqual(literalsOfRust(modules, BRAND_RULE), ["still.fail f", "still.fail i"]);
});

test("brand reads the app's, the core's and the station's files to one list, which only falls", () => {
  const dir = mkdtempSync(join(tmpdir(), "brand-words-"));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    mkdirSync(join(dir, "scripts"));
    for (const name of TARGETS.brand!.parts!) mkdirSync(join(dir, TARGETS[name]!.dir), { recursive: true });
    write("pion/app/packages/sfpages/src/share.pion", 'let mark = "still.fail"\n');
    write("pion/app/packages/sfpages/src/share_test.pion", 'let mark = "still.fail"\n');
    write("pion/station-main/packages/station_ops/src/a.pion", 'let a = "Use the still.fail app"\n');
    assert.equal(run(["--target", "brand", "--init"], dir).code, 0);
    const list = () => listOf(readFileSync(join(dir, TARGETS.brand!.list), "utf8"));
    assert.deepEqual(list(), ['pion/app/packages/sfpages/src/share.pion: "still.fail"', 'pion/station-main/packages/station_ops/src/a.pion: "Use the still.fail app"']);
    assert.equal(run(["--target", "brand"], dir).code, 0);
    write("pion/station-host/host_main/src/h.pion", 'let title = "still.fail"\n');
    assert.equal(run(["--target", "brand"], dir).code, 1, "a new one is refused");
    write("pion/station-host/host_main/src/h.pion", 'let title = product.name\n');
    write("pion/app/packages/sfpages/src/share.pion", "let mark = sf::product()\n");
    assert.equal(run(["--target", "brand", "--update"], dir).code, 0);
    assert.deepEqual(list(), ['pion/station-main/packages/station_ops/src/a.pion: "Use the still.fail app"']);
    for (const [path, text] of [
      ["pion/app/windows/setup.c", 'reg_str(k, L"Publisher", L"still.fail");\n'],
      ["pion/app/packages/stillfail_host/native/speech.c", 'open("still.fail");\n'],
      ["cloud/src/install.ts", "export const unit = `Description=still.fail station`;\n"],
      ["station/native/helper/Sources/StillfailHelper/Files.swift", 'let title = "still.fail Helper"\n'],
      ["station/native/screen/src/svc_proto.rs", 'pub const NAME: &str = "still.fail Screen Service";\n'],
    ] as const) {
      write(path, text);
      assert.equal(run(["--target", "brand"], dir).code, 1, `${path} is read`);
      rmSync(join(dir, path));
    }
    write("pion/app/packages/stillfail_host/native/speech_test.c", 'open("still.fail");\n');
    write("cloud/src/api.ts", 'export const a = "still.fail";\n');
    assert.equal(run(["--target", "brand"], dir).code, 0, "a test and the rest of the cloud are not");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literalsOf ignores comments (LF, CRLF, CR) and finds string, template, and regex literals", () => {
  const src = [
    "// 中文注释",
    "/* 多行\n       中文注释 */",
    'const a = "hello";',
    'const b = "中文";',
    "const c = '日本語';",
    "const d = `line one\n    line with 한국어\n    line three`;",
    "const e = /测试/;",
    "// CR-only comment\rconst f = \"行尾\";",
  ].join("\n");
  assert.deepEqual(literalsOf(src), ["中文", "日本語", "    line with 한국어", "/测试/", "行尾"]);
});

test("literalsOf tracks keywords, statement parens, and division accurately", () => {
  const src = `
    export default /默认/;
    export default /a'b/; // 中文注释 must not be swallowed
    async function f(x: string, cond: boolean, obj: { return: number }, xs: AsyncIterable<string>) {
      const n = (1 + 2) / 3; // "除号后注释一"
      const m = obj.return / 2; // "除号后注释二"
      const of = 10;
      const k = of / 2; // "变量of除法"
      if (cond) /foo'bar/.test(x); // 中文注释 must stay a comment
      if (cond) /条件/.test(x);
      for await (const item of xs) /异步/.test(item);
      if (x instanceof /实例/) return /返回/.test(x);
      switch (x) {
        case /分支/: break;
      }
      if (cond) return /返回二/.test(x);
      else /否则/.test(x);
      const val: number | null = 4;
      const arr: number[] = [4];
      const p = val! / 2; const s = "后置断言";
      const q = arr[0]! / 2; const s2 = "数组断言";
      if (!/取反/.test(x)) return !!/双取反/.test(x);
      if (x !== /不等/) return;
      return typeof /类型/ === "object";
    }
  `;
  assert.deepEqual(literalsOf(src), ["/默认/", "/条件/", "/异步/", "/实例/", "/返回/", "/分支/", "/返回二/", "/否则/", "后置断言", "数组断言", "/取反/", "/双取反/", "/不等/", "/类型/"]);
});

test("literalsOf catches Unicode escapes, non-BMP CJK, compat, Jamo, Bopomofo, halfwidth Katakana, and CJK symbols", () => {
  const src = [
    `const a = "\\u4e2d\\u6587";`,
    `const b = "\\u{20000}";`,
    `const c = /\\u4e2d/;`,
    `const d = "\\\\u4e2d";`, // escaped backslash: literal \u4e2d, not CJK
    `const e = "𠮷";`,
    `const f = "\uF900";`,
    `const g = "\u1100";`,
    `const h = "\u3105";`,
    `const i = "ｱ";`,
    `const j = "「」";`,
    `const k = "\u3000";`,
    `const l = "ー";`,
    `const m = "㈱";`,
    `const n = "Ａ";`,
    `const o = "hello … → · — “”";`,
  ].join("\n");
  assert.deepEqual(literalsOf(src), [
    "\\u4e2d\\u6587",
    "\\u{20000}",
    "/\\u4e2d/",
    "𠮷",
    "\uF900",
    "\u1100",
    "\u3105",
    "ｱ",
    "「」",
    "\u3000",
    "ー",
    "㈱",
    "Ａ",
  ]);
  assert.equal(decodeUnicodeEscapes("\\\\u4e2d"), "\\\\u4e2d");
  assert.equal(decodeUnicodeEscapes("\\u4e2d"), "中");
  assert.equal(decodeUnicodeEscapes("\\u{20BB7}"), "𠮷");
});

test("literalsOf honors real // non-ui: <reason> comments without self-exemption, sibling bleed, or template drift", () => {
  const src = `
    const ok1 = "待处理"; // non-ui: agent prompt naming UI button
    // non-ui: input matcher for Chinese command
    const ok2 = /^新对话$/;
    const bad1 = "未标记";
    const bad2 = "空理由"; // non-ui:
    const bad3 = "字符串自豁免 // non-ui: fake";
    const bad4 = "同行前字面量", ok3 = "同行后字面量"; // non-ui: only ok3
    const tpl = \`line1
\${
  // non-ui: inner ok
  "内嵌已标"
}
外层未标\`;
    const tpl2 = \`line1
\${
  "内嵌未标"
}
外层已标\`; // non-ui: outer tpl2 only
  `;
  assert.deepEqual(literalsOf(src), [
    "未标记",
    "空理由",
    "字符串自豁免 // non-ui: fake",
    "同行前字面量",
    "外层未标",
    "内嵌未标",
  ]);
});

test("literalsOf handles CRLF line continuations, nested templates, and CRLF allowlist", () => {
  const src = 'const a = "hello\\\r\n中文";\r\nconst b = `ok ${`内嵌`} done`;\r\n';
  assert.deepEqual(literalsOf(src), ["中文", "内嵌"]);
  assert.deepEqual(listOf("# header\r\nshared/a.ts: \"中\"\r\n\r\n"), ['shared/a.ts: "中"']);
});

test("resolveBase handles --base validation and computes merge-base for diverged ranges", () => {
  assert.equal(resolveBase(["--base", "HEAD"]), "HEAD");
  assert.equal(resolveBase([]), null);
  assert.throws(() => resolveBase(["--base"]), /requires a git ref/);
  assert.throws(() => resolveBase(["--base", "--update"]), /requires a git ref/);

  const dir = mkdtempSync(join(tmpdir(), "i18n-words-base-"));
  try {
    const git = initTempGit(dir);
    writeFileSync(join(dir, "a.txt"), "base\n");
    git("add", "a.txt");
    git("commit", "-m", "base");
    const baseCommit = git("rev-parse", "HEAD");

    git("checkout", "-b", "feature");
    writeFileSync(join(dir, "b.txt"), "feature\n");
    git("add", "b.txt");
    git("commit", "-m", "feature");

    git("checkout", "main");
    writeFileSync(join(dir, "a.txt"), "main-moved\n");
    git("add", "a.txt");
    git("commit", "-m", "main moved");

    git("checkout", "feature");
    assert.equal(resolveBase(["main..HEAD"], dir), baseCommit);
    assert.equal(resolveBase(["main...HEAD"], dir), baseCommit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run enforces duplicate counts, --update shrinking, shrink-only baseline, and invalid base errors", () => {
  const shared = (...args: string[]) => run(["--target", "shared", ...args], dir);
  const dir = mkdtempSync(join(tmpdir(), "i18n-words-list-"));
  try {
    const git = initTempGit(dir);
    mkdirSync(join(dir, "shared"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "shared/a.ts"), 'export const x = "甲";\nexport const y = "甲";\n');

    // Missing allowlist fails cleanly instead of throwing.
    assert.equal(shared().code, 1);

    // --init writes both duplicate occurrences.
    assert.equal(shared("--init").code, 0);
    assert.equal(listOf(readFileSync(join(dir, "scripts/shared-words.allow"), "utf8")).length, 2);

    git("add", "-A");
    git("commit", "-m", "init");

    // Clean check against HEAD passes.
    assert.equal(shared("--base", "HEAD").code, 0);

    // Unreadable baseline commit fails loudly.
    assert.equal(shared("--base", "nonexistent-ref-xyz").code, 1);

    // Adding a third duplicate fails without allowlist, and adding to allowlist fails against HEAD.
    writeFileSync(join(dir, "shared/a.ts"), 'export const x = "甲";\nexport const y = "甲";\nexport const z = "甲";\n');
    assert.equal(shared("--base", "HEAD").code, 1);
    const curAllow = readFileSync(join(dir, "scripts/shared-words.allow"), "utf8");
    writeFileSync(join(dir, "scripts/shared-words.allow"), curAllow + 'shared/a.ts: "甲"\n');
    const anew = shared("--base", "HEAD");
    assert.equal(anew.code, 1);
    assert.match(anew.stderr, /is listed anew/);

    // Removing one occurrence requires --update, which shrinks the list and passes.
    writeFileSync(join(dir, "scripts/shared-words.allow"), curAllow);
    writeFileSync(join(dir, "shared/a.ts"), 'export const x = "甲";\n');
    assert.equal(shared("--base", "HEAD").code, 1);
    assert.equal(shared("--update").code, 0);
    assert.equal(listOf(readFileSync(join(dir, "scripts/shared-words.allow"), "utf8")).length, 1);
    assert.equal(shared("--base", "HEAD").code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
