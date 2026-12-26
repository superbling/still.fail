// Every part speaks every language its people do (client/i18n/catalog): the words a person reads come from the
// catalog, not from a Chinese string in the code. For each target (TARGETS: the client core, shared, the
// web, and the Pion client core, station, station host, app and UI library, the org console, and the TUI) this reads each source file of its directory (but tests) and finds the string
// literals (each CJK-bearing line of a template literal, regular expressions too, in .tsx/.jsx files the text between
// JSX tags, and in .pion files `"…"` strings and `#|` raw lines) that contain a Chinese, Japanese or Korean character
// (including Unicode escapes), comments left out. Each must either be marked with a real
// `non-ui: <reason>` comment (`// non-ui: …`, or in a .tsx/.jsx file `{/* non-ui: … */}` too; trailing on its closing
// line, exempting only the immediately preceding literal, or standalone on the line before its opening line, for agent
// instructions, tool schemas, input matchers, or persisted data keys that people never read) or stand in the target's
// allowlist. That allowlist only falls: a literal gone from the code is taken out of it (`--update`), and none is added.
// It reads the files' text, not the program: a string put together as it runs passes. It is held against a slip.
// Prints each line that is not so, and fails then.
//   node scripts/i18n-words.ts (--target <name> | --all) [<base>..<head> | --base <ref>]   check tree and that each list only fell
//   node scripts/i18n-words.ts (--target <name> | --all) --update                         take out of the list what the code no longer says (never adds)
//   node scripts/i18n-words.ts --target <name> --init                                     write the list from the code (once)
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommentRange, Node } from "typescript";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Han (BMP + Extensions B-I + Compatibility Ideographs), Hiragana, Katakana (incl. halfwidth),
// Hangul (syllables + Jamo), Bopomofo, CJK symbols/enclosed/compat, compatibility forms, and fullwidth forms.
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u3003\u3008-\u3011\u3014-\u301f\u30fb-\u30fc\u3200-\u33ff\ufe10-\ufe6f\uff01-\uff60\uff65-\uff9f]/u;

/** What a literal is looked at for, and the comment that lets one be. */
export interface Rule {
  /** Whether a literal's line (its Unicode escapes read) is one to hold. */
  hit: (text: string) => boolean;
  /** The comment that exempts it, `// <mark>: <reason>`. */
  mark: string;
}
/** Words a person reads, written in the code: a Chinese, Japanese or Korean character. */
export const CJK_RULE: Rule = { hit: (text) => CJK.test(text), mark: "non-ui" };
const NAME_ALONE = /(?<![\w./@:-])still\.fail(?![\w/@-]|:\d|\.\w)/i;
/** The product's name written out, where the same code is another product too (client/i18n/brand.ts): still.fail alone,
 *  not in a host, a path, an address, an id or a file's name; or its first word a literal of its own, as a picture that
 *  colours the dot draws it. */
export const BRAND_RULE: Rule = { hit: (text) => NAME_ALONE.test(text) || /^\s*still\s*$/i.test(text), mark: "brand" };
/** The same where no name is drawn in pieces, and `still` is a word like another (a picture's kind). */
const BRAND_WHOLE_RULE: Rule = { hit: (text) => NAME_ALONE.test(text), mark: "brand" };

/** A directory whose literals are held to a list: the files read, the list, and what a failure tells to do instead. */
export interface Target {
  /** The directory read, from the repository's root. */
  dir: string;
  /** Its allowlist, from the repository's root. */
  list: string;
  /** What its literals are looked at for (CJK_RULE where none is given). */
  rule?: Rule;
  /** Read these targets' files instead of `dir`'s, by their names, and `files` with them. */
  parts?: string[];
  /** Files read beside the `parts`': a directory, and which of its files by their path under it; by a rule
   *  of their own where they have one. */
  files?: { dir: string; reads: (path: string) => boolean; rule?: Rule }[];
  /** The endings of the files read (never a test, `.test.*` or `_test.pion`, nor a declaration, `.d.ts`). */
  exts: string[];
  /** Directories under `dir` not read: code built elsewhere. */
  excludeDirs: string[];
  /** Whether a file is read, by its path under `dir` (`/`-separated): where not every file of `dir` ships. */
  reads?: (path: string) => boolean;
  /** The source as checked: what a generator writes in it blanked line for line (line numbers kept, so a standalone
   *  `// non-ui:` still marks the line after it), by its path under `dir`. */
  generated?: (path: string, source: string) => string;
  /** Said under each literal not so: where a person's words go instead. */
  message: string;
  /** The list's first lines. */
  header: string;
}

/** The files `pion/app/scripts/gen-carried.mjs` writes tables into (its PACKAGES), by path under the app's packages. */
export const CARRIED_TABLE_FILES = ["sfbase/src/words_tables.pion", "settings/src/words_tables.pion"];
/** The file it writes the web blocks into. */
export const CARRIED_WEB_FILE = "sfbase/src/00_init_order.pion";
/** The packed word tables it writes (its LANGS). */
export const CARRIED_PACKED = ["zh", "zh_tw", "en", "ja", "ko"].map((l) => `${l}_packed`);
/** The web blocks it writes in sfbase (its WEB, and the icons). */
export const CARRIED_WEB = ["viz_css", "viz_bridge", "viz_components", "page_js", "viz_icons"];

/// The source with what `gen-carried.mjs` wrote blanked, line for line. Only a shape it writes is skipped (a packed table
/// up to its closing `""`, a web block of `#|` lines): any other shape is read, so a broken one fails in plain sight.
export function carriedBlank(path: string, source: string): string {
  const [tables, blocks] = [CARRIED_TABLE_FILES.includes(path), path === CARRIED_WEB_FILE];
  if (!tables && !blocks) return source;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const packed = /^let (\w+) : String =$/.exec(lines[i]!);
    if (tables && packed !== null && CARRIED_PACKED.includes(packed[1]!)) {
      let j = i + 1;
      while (j < lines.length && lines[j]!.endsWith('\\u{1e}" +')) j++;
      if (lines[j] === '""') {
        for (let k = i; k <= j; k++) lines[k] = '""';
        i = j;
      }
      continue;
    }
    const web = /^pub let (\w+) : String =$/.exec(lines[i]!);
    if (blocks && web !== null && CARRIED_WEB.includes(web[1]!)) {
      let j = i;
      while (j + 1 < lines.length && lines[j + 1]!.startsWith("#|")) j++;
      for (let k = i; k <= j; k++) lines[k] = '""';
      i = j;
    }
  }
  return lines.join("\n");
}

/// Directories of the app's packages that no shipped build links (not in the `[dependencies]` closure of stillfail_host and
/// stillfail_web: test-pinned).
const APP_UNSHIPPED = [
  "app_state", "sf_smoke", "sfapp_pages_test", "sfapp_realsize", "sfapptest", "sfbench", "sffilm", "sffixture",
  "sfgraphic", "sfkept", "sfplugin_fixture", "sfrealsize", "sfreplay", "sfreplay_flows", "sfscreens", "sfstorybook",
  "stillfail_host_rerecord",
];

/// C, Objective-C and Java sources that ship: not a test (`…_test.c`), an e2e's host, nor a build's output.
const nativeSource = (path: string) => /\.(c|h|m|java)$/.test(path) && !/(_test|_e2e)\.\w+$|(^|\/)(tests?|e2e|build|target|\.pion)\//.test(path);

export const TARGETS: Record<string, Target> = {
  shared: {
    dir: "shared",
    list: "scripts/shared-words.allow",
    exts: [".ts"],
    excludeDirs: [],
    message: `a person's words go through the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json, same keys in all five), never as a literal. If these words are never shown to a person (agent instructions, input matcher, data kept), mark the line with "// non-ui: <reason>" instead of adding to scripts/shared-words.allow.`,
    header: `# Chinese (or Japanese, Korean) string literal lines of shared that are not a person's words, or not yet the
# catalog's (scripts/i18n-words.ts --target shared): what an agent is told, what is matched on input, data kept. This
# list only falls: \`node scripts/i18n-words.ts --target shared --update\` takes out what the code no longer says. A
# person's words go through client/i18n/catalog, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  web: {
    dir: "web/src",
    list: "scripts/web-words.allow",
    exts: [".ts", ".tsx", ".js", ".jsx"],
    excludeDirs: ["core/iroh-pkg"],
    message: `a person's words go through t("web-….") and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/web-*.json, same keys in all five; the app's load and WebGL 2 guide through bootText and web-boot.json), never as a literal. If these words are never shown to a person (input matcher, data kept), mark the line with "// non-ui: <reason>" (in JSX, {/* non-ui: <reason> */}) instead of adding to scripts/web-words.allow.`,
    header: `# Chinese (or Japanese, Korean) string literal lines and JSX text of web/src that are not a person's words
# (scripts/i18n-words.ts --target web). This list only falls: \`node scripts/i18n-words.ts --target web --update\` takes
# out what the code no longer says. A person's words go through t() and client/i18n/catalog/<lang>/web-*.json, never in
# here. For new non-user-facing literals, mark the line with \`// non-ui: <reason>\` (in JSX,
# \`{/* non-ui: <reason> */}\`) instead of adding here.
`,
  },
  "pion-core": {
    dir: "pion/client-core/packages",
    list: "scripts/pion-core-words.allow",
    exts: [".pion"],
    // (the gate driver ships in no app)
    excludeDirs: ["core_gate"],
    // As scripts/gen-pion-i18n.mjs reads them: the packages' `src`, not the one catalog it writes.
    reads: (path) => path.split("/").includes("src") && !/^i18n\/src\/catalog_gen(_[0-9]+)?\.pion$/.test(path),
    message: `a person's words go through i18n::tr(lang, "…") (or tr_branded) with the key the TypeScript core says, and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json, same keys in all five; node scripts/gen-pion-i18n.mjs --client-core), never as a literal. If these words are never shown to a person (agent instructions, input matcher, data kept), mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-core-words.allow (a run of #| raw lines takes it standalone on the line before the run: after #| it is the string's words).`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/client-core/packages that are not a person's words, or
# not yet the catalog's (scripts/i18n-words.ts --target pion-core): what is matched on input, data kept, words the
# TypeScript core says as literals too. This list only falls: \`node scripts/i18n-words.ts --target pion-core --update\`
# takes out what the code no longer says. A person's words go through i18n::tr() and client/i18n/catalog, never in
# here. For new non-user-facing literals, mark the line with \`// non-ui: <reason>\` instead of adding here.
`,
  },
  "pion-station": {
    dir: "pion/station-main/packages",
    list: "scripts/pion-station-words.allow",
    exts: [".pion"],
    excludeDirs: [],
    // (not the catalog scripts/gen-pion-i18n.mjs --station writes)
    reads: (path) => !/(^|\/)i18n_catalog[^/]*\.pion$/.test(path),
    message: `a person's words go through the station's tr(lang, "station.…") and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json, same keys in all five; node pion/station-main/scripts/gen-i18n.mjs), never as a literal. If these words are never shown to a person (agent instructions, tool schema, input matcher), mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-station-words.allow (a run of #| raw lines takes it standalone on the line before the run: after #| it is the string's words).`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/station-main/packages that are not a person's words, or
# not yet the catalog's (scripts/i18n-words.ts --target pion-station): what an agent is told or reads, what is matched
# on input, data kept on disk. This list only falls: \`node scripts/i18n-words.ts --target pion-station --update\` takes
# out what the code no longer says. A person's words go through tr(lang, "station.…") and
# client/i18n/catalog/<lang>/station.json, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  "pion-station-host": {
    dir: "pion/station-host",
    list: "scripts/pion-station-host-words.allow",
    exts: [".pion"],
    excludeDirs: ["tests", "e2e"],
    // (what ships: not a package's tests or integration harness, nor a build cache)
    reads: (path) => !path.split("/").some((s) => s === "tests" || s === "e2e" || s === "integration" || s === ".pion-cache"),
    message: `a person's words go through host_upkeep::Words (config_lang, words_for, in_lang) or station_ops::tr_with_product with a key of its own, and the catalog (client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json, same keys in all five; node pion/station-main/scripts/gen-i18n.mjs), never as a literal. If these words are never shown to a person (agent instructions, tool schema, input matcher, wire data), mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-station-host-words.allow (a run of #| raw lines takes it standalone on the line before the run: after #| it is the string's words).`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/station-host that are not a person's words, or not yet
# the catalog's (scripts/i18n-words.ts --target pion-station-host): what an agent is told or reads, what is matched on
# input, labels older cores show. This list only falls: \`node scripts/i18n-words.ts --target pion-station-host --update\`
# takes out what the code no longer says. A person's words go through Words::tr and
# client/i18n/catalog/<lang>/station.json, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  "pion-app": {
    dir: "pion/app/packages",
    list: "scripts/pion-app-words.allow",
    exts: [".pion"],
    // (no shipped build links these: not in the [dependencies] closure of stillfail_host and stillfail_web; test-pinned)
    excludeDirs: APP_UNSHIPPED,
    // (a package's src, not a fixture mode's made-up data: fixture*.pion, *_fixture.pion, usage_real.pion)
    reads: (path) => path.split("/")[1] === "src" && !/(^|\/)(fixture[^/]*|[^/]*_fixture|usage_real)\.pion$/.test(path),
    generated: carriedBlank,
    message: `a person's words go through sf::t("…") (in packages/settings its own tr/fill) with a key of client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json listed in sfbase's or settings' words_keys (node pion/app/scripts/gen-carried.mjs), never as a literal. If these words are never shown to a person (input matcher, search words, fixture data), mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-app-words.allow (a run of #| raw lines takes it standalone on the line before the run).`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/app/packages that are not a person's words, or not yet the
# catalog's (scripts/i18n-words.ts --target pion-app): what is matched on input, search words, type samples, what core
# says. What gen-carried.mjs writes (word tables, web blocks) is not read. This list only falls: \`node
# scripts/i18n-words.ts --target pion-app --update\` takes out what the code no longer says. A person's words go through
# sf::t() and client/i18n/catalog, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  "pion-ui": {
    dir: "pion/ui/packages",
    list: "scripts/pion-ui-words.allow",
    exts: [".pion"],
    excludeDirs: [],
    // (not default_words.pion: sf's own zh/en words when no app told it its own)
    reads: (path) => path.split("/")[1] === "src" && path !== "sf/src/default_words.pion",
    message: `sf's words go through t("…") with a key of client/i18n/catalog (its zh and en also in sf/src/default_words.pion, the key in pion/app's sfbase words_keys: node pion/app/scripts/gen-carried.mjs), never as a literal. If never shown to a person, mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-ui-words.allow.`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/ui/packages that are not a person's words
# (scripts/i18n-words.ts --target pion-ui): what is matched on input, type-setting marks. This list only falls: \`node
# scripts/i18n-words.ts --target pion-ui --update\` takes out what the code no longer says. A person's words go through
# t() and client/i18n/catalog, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  "pion-tui": {
    dir: "pion/tui/packages",
    list: "scripts/pion-tui-words.allow",
    exts: [".pion"],
    // (the engine demo does not ship: its CJK samples are width-test fixtures)
    excludeDirs: ["demo"],
    // (each package's src, not the generated words_gen.pion nor the demo fixtures)
    reads: (path) =>
      path.split("/")[1] === "src" &&
      !/^(tui_words\/src\/words_gen|workbench\/src\/demo_data|app_core\/src\/demo)\.pion$/.test(path),
    message: `the TUI's words go through tui_words::tr("tui.ui.…") with a key of client/i18n/catalog/{zh,zh-TW,en,ja,ko}/tui.json (node pion/tui/scripts/gen-words.mjs), never as a literal. If never shown to a person (input matcher, glyph, fixture), mark the line with "// non-ui: <reason>" instead of adding to scripts/pion-tui-words.allow.`,
    header: `# Chinese (or Japanese, Korean) string literal lines of pion/tui/packages that are not a person's words
# (scripts/i18n-words.ts --target pion-tui). This list only falls: \`node scripts/i18n-words.ts --target pion-tui
# --update\` takes out what the code no longer says. A person's words go through tui_words::tr() and
# client/i18n/catalog/<lang>/tui.json, never in here. For new non-user-facing literals, mark the line with
# \`// non-ui: <reason>\` instead of adding here.
`,
  },
  brand: {
    dir: "",
    list: "scripts/brand-words.allow",
    rule: BRAND_RULE,
    // (web/src is not read: its pages' names are the build's or the deploy's, cloud/deploy.py rebrand_static)
    parts: ["pion-app", "pion-ui", "pion-core", "pion-station-host", "pion-station"],
    // (the native halves of the app and the Pion station, the Windows installer, and the stations' installers the cloud
    // serves; the rest of cloud/src says its words by the catalog, branded as they are said; what a Mac and Windows show
    // of the station's own: the Helper, whose Product.swift holds the one fallback, and the screen service)
    files: [
      { dir: "pion/app", reads: nativeSource },
      { dir: "pion/station-host", reads: nativeSource },
      { dir: "pion/station-main/packages", reads: nativeSource },
      { dir: "cloud/src", reads: (path) => path === "install.ts" || path === "install-windows.ts" },
      { dir: "station/native/helper/Sources", reads: (path) => path.endsWith(".swift") && path !== "StillfailHelper/Product.swift", rule: BRAND_WHOLE_RULE },
      { dir: "station/native/screen/src", reads: (path) => path.endsWith(".rs"), rule: BRAND_WHOLE_RULE },
    ],
    exts: [],
    excludeDirs: [],
    message: `the same code is monoid's too: a person reads the product's own name, never still.fail's written out. The app says sf::product() (or sf::branded(…)), the client core i18n::product_of(self.cloud_origin).name (or tr_branded), the Pion station Words' product.name (host_upkeep::config_lang) or station_ops::product_of. If no one reads it as this product's name (agent instructions, a log, a wire value, the other product meant), mark the line with "// brand: <reason>" instead of adding to scripts/brand-words.allow.`,
    header: `# String literal lines that write still.fail's name out (scripts/i18n-words.ts --target brand), in the app, its UI library,
# the client core and the station: agents' instructions, logs, errors, wire values, words branded where they are
# said. The same code is monoid's too, so a name a person reads is the product's own, never in here. This list only
# falls: \`node scripts/i18n-words.ts --target brand --update\` takes out what the code no longer says. For a new one no
# person reads as this product's name, mark the line with \`// brand: <reason>\` instead of adding here.
`,
  },
};

const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "default",
  "in",
  "instanceof",
  "void",
  "delete",
  "throw",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "stmt)",
]);

const STMT_PAREN_KEYWORDS = new Set(["if", "while", "for", "for-await", "with"]);

// Real `// non-ui: <reason>` comment token (non-empty reason; the rule's mark) exempting a non-user-facing literal.
const markComment = (rule: Rule) => new RegExp(String.raw`^//[^\r\n]*\b${rule.mark}:\s*\S`);
// The same in a block comment (JSX's `{/* non-ui: <reason> */}`), read in .tsx/.jsx files.
const markBlock = (rule: Rule) => new RegExp(String.raw`^/\*[\s\S]*?\b${rule.mark}:\s*\S[\s\S]*\*/$`);

type ScannedLiteral = {
  startLine: number;
  endLine: number;
  endOffset: number;
  entries: { text: string; line: number }[];
};

type NonUiComment = {
  line: number;
  startOffset: number;
  standalone: boolean;
};

function walk(dir: string, target: Target, top: string, out: string[]): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const path = relative(top, p).split(sep).join("/");
    if (e.isDirectory()) {
      if (!target.excludeDirs.includes(path)) walk(p, target, top, out);
    } else if (
      e.isFile() &&
      target.exts.some((ext) => e.name.endsWith(ext)) &&
      !/\.test\.[cm]?[jt]sx?$/.test(e.name) &&
      !e.name.endsWith("_test.pion") &&
      !e.name.endsWith(".d.ts") &&
      (target.reads?.(path) ?? true)
    ) {
      out.push(p);
    }
  }
  return out;
}

/// Decode JS Unicode escapes (`\uXXXX`, `\u{...}`), honoring escaped backslashes (`\\u4e2d` stays literal).
export function decodeUnicodeEscapes(raw: string): string {
  return raw.replace(/\\(\\|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4}))/g, (m, esc, braced, hex4) => {
    if (esc === "\\") return "\\\\";
    const code = parseInt(braced ?? hex4, 16);
    if (!Number.isFinite(code) || code > 0x10ffff) return m;
    try {
      return String.fromCodePoint(code);
    } catch {
      return m;
    }
  });
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\r") {
      if (source[i + 1] === "\n") i++;
      starts.push(i + 1);
    } else if (c === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineIndexAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/// Each raw line of `source` from `startOffset` to `endOffset` that has a CJK character (or an escape for one), with
/// its line.
function splitLiteralEntries(rule: Rule, source: string, lineStarts: number[], startOffset: number, endOffset: number): { text: string; line: number }[] {
  const entries: { text: string; line: number }[] = [];
  let segStart = startOffset;
  let i = startOffset;
  while (i < endOffset) {
    const c = source[i];
    if (c === "\r" || c === "\n") {
      const lineText = source.slice(segStart, i);
      if (rule.hit(decodeUnicodeEscapes(lineText))) entries.push({ text: lineText, line: lineIndexAt(lineStarts, segStart) });
      i += c === "\r" && source[i + 1] === "\n" ? 2 : 1;
      segStart = i;
    } else {
      i++;
    }
  }
  const tail = source.slice(segStart, endOffset);
  if (rule.hit(decodeUnicodeEscapes(tail))) entries.push({ text: tail, line: lineIndexAt(lineStarts, segStart) });
  return entries;
}

/// The CJK lines of the literals no `non-ui:` comment exempts: one standalone on the line before a literal's first
/// exempts it, one trailing exempts only the literal ending last before it on its line.
function unexempted(literals: ScannedLiteral[], nonUiComments: NonUiComment[]): string[] {
  const exempt = new Set<number>();
  const standaloneLines = new Set<number>();
  for (const c of nonUiComments) {
    if (c.standalone) {
      standaloneLines.add(c.line);
    } else {
      // Trailing `// non-ui: <reason>` exempts ONLY the single literal immediately preceding it on the same line.
      let bestIdx = -1;
      let bestEnd = -1;
      for (let i = 0; i < literals.length; i++) {
        const lit = literals[i]!;
        if (lit.endLine === c.line && lit.endOffset <= c.startOffset && lit.endOffset > bestEnd) {
          bestEnd = lit.endOffset;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) exempt.add(bestIdx);
    }
  }
  for (let i = 0; i < literals.length; i++) {
    if (standaloneLines.has(literals[i]!.startLine - 1)) exempt.add(i);
  }

  const found: string[] = [];
  for (let i = 0; i < literals.length; i++) {
    if (exempt.has(i)) continue;
    for (const e of literals[i]!.entries) found.push(e.text);
  }
  return found;
}

/// The string/regex literal lines of `source` containing a CJK character (or Unicode escape for one),
/// excluding literals marked with a real `// non-ui: <reason>` comment token (standalone on the preceding
/// line, or trailing on the literal's closing line where it exempts only the immediately preceding literal).
/// Multiline template literals are split by line using real source offsets so unrelated English edits or
/// multiline `${…}` interpolations never drift line mapping. For .ts/.js/.mjs: JSX is literalsOfTsx's.
export function literalsOf(source: string, rule: Rule = CJK_RULE): string[] {
  const marked = markComment(rule);
  const literals: ScannedLiteral[] = [];
  const nonUiComments: NonUiComment[] = [];
  const n = source.length;
  const lineStarts = buildLineStarts(source);

  const regexAfter = (tok: string) =>
    tok === "" || REGEX_KEYWORDS.has(tok) || (tok.length === 1 && "(=,:[!&|?{};+-*%<>~^".includes(tok));

  /// Past the code that runs from `at` to the `}` that closes a `${` (or the end), its strings collected.
  const code = (at: number, stopAtBrace: boolean): number => {
    let lastToken = "";
    let depth = 0;
    const parenStack: boolean[] = [];
    while (at < n) {
      const c = source[at]!;
      const two = source.slice(at, at + 2);
      if (two === "//") {
        let end = at + 2;
        while (end < n && source[end] !== "\n" && source[end] !== "\r") end++;
        const commentText = source.slice(at, end);
        if (marked.test(commentText)) {
          const line = lineIndexAt(lineStarts, at);
          const standalone = source.slice(lineStarts[line]!, at).trim() === "";
          nonUiComments.push({ line, startOffset: at, standalone });
        }
        at = end;
      } else if (two === "/*") {
        const close = source.indexOf("*/", at + 2);
        at = close < 0 ? n : close + 2;
      } else if (c === '"' || c === "'") {
        let end = at + 1;
        while (end < n && source[end] !== c && source[end] !== "\n" && source[end] !== "\r") {
          if (source[end] === "\\") {
            end += source[end + 1] === "\r" && source[end + 2] === "\n" ? 3 : 2;
          } else {
            end++;
          }
        }
        const closePos = end < n ? end : n - 1;
        literals.push({
          startLine: lineIndexAt(lineStarts, at),
          endLine: lineIndexAt(lineStarts, closePos),
          endOffset: end < n ? end + 1 : n,
          entries: splitLiteralEntries(rule, source, lineStarts, at + 1, end),
        });
        at = end < n ? end + 1 : n;
        lastToken = "lit";
      } else if (c === "`") {
        at = template(at + 1, at);
        lastToken = "lit";
      } else if (c === "/" && regexAfter(lastToken)) {
        let end = at + 1;
        let inClass = false;
        while (end < n && source[end] !== "\n" && source[end] !== "\r" && (source[end] !== "/" || inClass)) {
          if (source[end] === "\\") end++;
          else if (source[end] === "[") inClass = true;
          else if (source[end] === "]") inClass = false;
          end++;
        }
        if (source[end] === "/") {
          const raw = source.slice(at, end + 1);
          const line = lineIndexAt(lineStarts, at);
          const entries = rule.hit(decodeUnicodeEscapes(raw.slice(1, -1))) ? [{ text: raw, line }] : [];
          literals.push({ startLine: line, endLine: line, endOffset: end + 1, entries });
          at = end + 1;
          lastToken = "lit";
        } else {
          at++;
          lastToken = "/";
        }
      } else if (/[A-Za-z_$]/.test(c)) {
        let end = at + 1;
        while (end < n && /[\w$]/.test(source[end]!)) end++;
        const word = source.slice(at, end);
        if (lastToken === ".") lastToken = ".prop";
        else if (lastToken === "for" && word === "await") lastToken = "for-await";
        else lastToken = word;
        at = end;
      } else if (/[0-9]/.test(c)) {
        let end = at + 1;
        while (end < n && /[\w.]/.test(source[end]!)) end++;
        lastToken = "0";
        at = end;
      } else if (two === "++" || two === "--") {
        lastToken = two;
        at += 2;
      } else {
        if (c === "{") {
          depth++;
          lastToken = "{";
        } else if (c === "}") {
          if (stopAtBrace && depth === 0) return at + 1;
          depth--;
          lastToken = "}";
        } else if (c === "(") {
          parenStack.push(STMT_PAREN_KEYWORDS.has(lastToken));
          lastToken = "(";
        } else if (c === ")") {
          const isStmt = parenStack.pop() ?? false;
          lastToken = isStmt ? "stmt)" : ")";
        } else if (c === "!") {
          // Unary `!` / `!!` / `!==` may precede a regex literal, whereas TS postfix non-null `expr!` precedes `/`.
          lastToken = regexAfter(lastToken) ? "!" : "post!";
        } else if (!/\s/.test(c)) {
          lastToken = c;
        }
        at++;
      }
    }
    return at;
  };

  /// Past the template whose text starts at `from`, its CJK lines collected with real source line numbers
  /// and its `${…}` read as code.
  const template = (from: number, openAt: number): number => {
    let at = from;
    const entries: { text: string; line: number }[] = [];
    let cur = "";
    let curLine = lineIndexAt(lineStarts, openAt);
    const flush = () => {
      if (rule.hit(decodeUnicodeEscapes(cur))) entries.push({ text: cur, line: curLine });
      cur = "";
    };
    while (at < n && source[at] !== "`") {
      if (source[at] === "\\") {
        if (source[at + 1] === "\r" && source[at + 2] === "\n") {
          cur += "\\";
          flush();
          at += 3;
          curLine = lineIndexAt(lineStarts, at);
        } else if (source[at + 1] === "\n" || source[at + 1] === "\r") {
          cur += "\\";
          flush();
          at += 2;
          curLine = lineIndexAt(lineStarts, at);
        } else {
          cur += source.slice(at, at + 2);
          at += 2;
        }
      } else if (source[at] === "\r" || source[at] === "\n") {
        flush();
        at += source[at] === "\r" && source[at + 1] === "\n" ? 2 : 1;
        curLine = lineIndexAt(lineStarts, at);
      } else if (source[at] === "$" && source[at + 1] === "{") {
        cur += "${}";
        at = code(at + 2, true);
      } else {
        cur += source[at++];
      }
    }
    flush();
    const closePos = at < n ? at : n - 1;
    literals.push({
      startLine: lineIndexAt(lineStarts, openAt),
      endLine: lineIndexAt(lineStarts, closePos),
      endOffset: at < n ? at + 1 : n,
      entries,
    });
    return at < n ? at + 1 : n;
  };

  code(0, false);
  return unexempted(literals, nonUiComments);
}

/// As literalsOf, for .pion: `"…"` strings (one line each; a `\{…}` in one is read as code, its strings its own),
/// `#|` raw strings (each line from `#|` to its end, a run of them on consecutive lines one literal: what follows `#|`
/// on its line is the string's, a `//` too) and char literals (`'中'`), comments (`//`, `///`; Pion has no block
/// comments) left out. `// non-ui: <reason>` marks as in .ts: standalone, the literal starting on the next line (a raw
/// run whole); trailing, the one just before it on its line.
export function literalsOfPion(source: string, rule: Rule = CJK_RULE): string[] {
  const marked = markComment(rule);
  const literals: ScannedLiteral[] = [];
  const nonUiComments: NonUiComment[] = [];
  const n = source.length;
  const lineStarts = buildLineStarts(source);
  const isEol = (c: string | undefined) => c === "\n" || c === "\r";

  /// Past the code from `at` to the `}` closing a `\{` (or the end), its literals collected.
  const code = (at: number, stopAtBrace: boolean): number => {
    let depth = 0;
    while (at < n) {
      const c = source[at]!;
      const two = source.slice(at, at + 2);
      if (two === "//") {
        let end = at + 2;
        while (end < n && !isEol(source[end])) end++;
        if (marked.test(source.slice(at, end))) {
          const line = lineIndexAt(lineStarts, at);
          nonUiComments.push({ line, startOffset: at, standalone: source.slice(lineStarts[line]!, at).trim() === "" });
        }
        at = end;
      } else if (two === "#|") {
        at = raw(at);
      } else if (c === '"') {
        at = string(at);
      } else if (c === "'") {
        // (a char literal: `'"'`, `'\''`, `'\u{4e2d}'`, `'中'`; else a lone `'`)
        const m = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|o[0-7]{3}|.)|[^\\'\n\r])'/u.exec(source.slice(at, at + 16));
        if (m) {
          const line = lineIndexAt(lineStarts, at);
          const text = m[0].slice(1, -1);
          literals.push({ startLine: line, endLine: line, endOffset: at + m[0].length, entries: rule.hit(decodeUnicodeEscapes(text)) ? [{ text, line }] : [] });
        }
        at += m ? m[0].length : 1;
      } else if (c === "{") {
        depth++;
        at++;
      } else if (c === "}") {
        if (stopAtBrace && depth === 0) return at + 1;
        depth--;
        at++;
      } else {
        at++;
      }
    }
    return at;
  };

  /// Past the run of `#|` lines starting at `open` (each to its line's end; the next on the very next line, after
  /// nothing but spaces), each CJK line of it an entry.
  const raw = (open: number): number => {
    const entries: { text: string; line: number }[] = [];
    let at = open;
    let end = open;
    for (;;) {
      end = at + 2;
      while (end < n && !isEol(source[end])) end++;
      entries.push(...splitLiteralEntries(rule, source, lineStarts, at + 2, end));
      let next = end;
      if (source[next] === "\r" && source[next + 1] === "\n") next += 2;
      else if (isEol(source[next])) next += 1;
      else break;
      while (next < n && (source[next] === " " || source[next] === "\t")) next++;
      if (source.slice(next, next + 2) !== "#|") break;
      at = next;
    }
    literals.push({ startLine: lineIndexAt(lineStarts, open), endLine: lineIndexAt(lineStarts, end), endOffset: end, entries });
    return end;
  };

  /// Past the string opening at `open`: its text if it has a CJK character, each `\{…}` in it written `\{}` and read as code.
  const string = (open: number): number => {
    let at = open + 1;
    let text = "";
    while (at < n && source[at] !== '"' && !isEol(source[at])) {
      if (source[at] === "\\" && source[at + 1] === "{") {
        text += "\\{}";
        at = code(at + 2, true);
      } else if (source[at] === "\\" && !isEol(source[at + 1])) {
        text += source.slice(at, at + 2);
        at += 2;
      } else {
        text += source[at++];
      }
    }
    const line = lineIndexAt(lineStarts, open);
    const end = at < n && source[at] === '"' ? at + 1 : at;
    literals.push({ startLine: line, endLine: lineIndexAt(lineStarts, Math.max(open, end - 1)), endOffset: end, entries: rule.hit(decodeUnicodeEscapes(text)) ? [{ text, line }] : [] });
    return end;
  };

  code(0, false);
  return unexempted(literals, nonUiComments);
}

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
/** TypeScript's parser (the repository's devDependency), loaded with the first .tsx/.jsx file read. */
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// As literalsOf, for .tsx/.jsx: read by TypeScript's parser, as a hand lexer cannot tell a JSX closing tag's `/`
/// (`</Link>`) from a regular expression's. JSX text is a literal too, each CJK line of it trimmed (JSX collapses the
/// whitespace about it). A comment is one only where the parser says the code has one: what looks like a comment in a
/// string or in JSX text is that string's or that text's, never a `non-ui:` mark. `{/* non-ui: <reason> */}` marks as
/// `// non-ui: <reason>` does: standalone on its line (but the braces), or trailing.
export function literalsOfTsx(source: string, rule: Rule = CJK_RULE): string[] {
  const marked = markComment(rule);
  const ts = typescript();
  const sf = ts.createSourceFile("file.tsx", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const lineStarts = buildLineStarts(source);
  const lineOf = (offset: number) => lineIndexAt(lineStarts, offset);
  const literals: ScannedLiteral[] = [];
  const comments = new Map<string, CommentRange>();
  // (JSX text's spans: a `//` there is words, though the comment scanner reads one)
  const jsxTexts: [number, number][] = [];

  const scan = (ranges: readonly CommentRange[] | undefined) => {
    for (const r of ranges ?? []) comments.set(`${r.pos}:${r.end}`, r);
  };
  // The comments about a token's edge: on its line (trailing) and on the lines after (leading).
  const trivia = (at: number) => {
    scan(ts.getLeadingCommentRanges(source, at));
    scan(ts.getTrailingCommentRanges(source, at));
  };

  /// A template's CJK lines from its text's spans (between the backticks, `${…}` left out), each `${…}` written `${}`
  /// on the line it opened on, as literalsOf writes them.
  const templateEntries = (spans: [number, number][], openAt: number) => {
    const entries: { text: string; line: number }[] = [];
    let cur = "";
    let curLine = lineOf(openAt);
    const flush = () => {
      if (rule.hit(decodeUnicodeEscapes(cur))) entries.push({ text: cur, line: curLine });
      cur = "";
    };
    spans.forEach(([from, to], i) => {
      if (i > 0) cur += "${}";
      let at = from;
      while (at < to) {
        const c = source[at]!;
        if (c === "\\") {
          const skip = source[at + 1] === "\r" && source[at + 2] === "\n" ? 3 : source[at + 1] === "\n" || source[at + 1] === "\r" ? 2 : 0;
          if (skip > 0) {
            cur += "\\";
            flush();
            at += skip;
            curLine = lineOf(at);
          } else {
            cur += source.slice(at, at + 2);
            at += 2;
          }
        } else if (c === "\r" || c === "\n") {
          flush();
          at += c === "\r" && source[at + 1] === "\n" ? 2 : 1;
          curLine = lineOf(at);
        } else {
          cur += c;
          at++;
        }
      }
    });
    flush();
    return entries;
  };

  const visit = (node: Node): void => {
    trivia(node.pos);
    trivia(node.end);
    if (ts.isStringLiteral(node)) {
      const start = node.getStart(sf);
      literals.push({ startLine: lineOf(start), endLine: lineOf(node.end - 1), endOffset: node.end, entries: splitLiteralEntries(rule, source, lineStarts, start + 1, node.end - 1) });
    } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
      const start = node.getStart(sf);
      literals.push({ startLine: lineOf(start), endLine: lineOf(node.end - 1), endOffset: node.end, entries: templateEntries([[start + 1, node.end - 1]], start) });
    } else if (ts.isTemplateExpression(node)) {
      const start = node.getStart(sf);
      const spans: [number, number][] = [[start + 1, node.head.end - 2]];
      for (const span of node.templateSpans) spans.push([span.literal.getStart(sf) + 1, span.literal.end - (ts.isTemplateTail(span.literal) ? 1 : 2)]);
      literals.push({ startLine: lineOf(start), endLine: lineOf(node.end - 1), endOffset: node.end, entries: templateEntries(spans, start) });
    } else if (ts.isRegularExpressionLiteral(node)) {
      const start = node.getStart(sf);
      const raw = source.slice(start, node.end);
      const body = raw.slice(0, raw.lastIndexOf("/") + 1);
      const line = lineOf(start);
      literals.push({ startLine: line, endLine: line, endOffset: node.end, entries: rule.hit(decodeUnicodeEscapes(body.slice(1, -1))) ? [{ text: body, line }] : [] });
    } else if (ts.isJsxText(node)) {
      jsxTexts.push([node.pos, node.end]);
      const raw = source.slice(node.pos, node.end);
      const first = node.pos + (raw.length - raw.trimStart().length);
      const last = node.end - (raw.length - raw.trimEnd().length);
      if (first < last) {
        // (JSX text is not unescaped: `中` in it is those six characters)
        const entries = splitLiteralEntries(rule, source, lineStarts, first, last)
          .map((e) => ({ text: e.text.trim(), line: e.line }))
          .filter((e) => rule.hit(e.text));
        literals.push({ startLine: lineOf(first), endLine: lineOf(last - 1), endOffset: last, entries });
      }
    } else if (ts.isJsxExpression(node) && !node.expression) {
      // (`{/* … */}`: the comment is all there is inside the braces)
      trivia(node.getStart(sf) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const markedBlock = markBlock(rule);
  const nonUiComments: NonUiComment[] = [];
  for (const r of comments.values()) {
    if (jsxTexts.some(([from, to]) => r.pos >= from && r.pos < to)) continue;
    const text = source.slice(r.pos, r.end);
    const single = r.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    if (!(single ? marked : markedBlock).test(text)) continue;
    const startLine = lineOf(r.pos);
    const endLine = lineOf(r.end - 1);
    const before = source.slice(lineStarts[startLine]!, r.pos);
    const after = source.slice(r.end, lineStarts[endLine + 1] ?? source.length);
    const standalone = /^\s*\{?\s*$/.test(before) && (single || /^\s*\}?\s*$/.test(after));
    nonUiComments.push({ line: standalone ? endLine : startLine, startOffset: r.pos, standalone });
  }
  return unexempted(literals, nonUiComments);
}

const C_TOKENS = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])+'/g;
// (a string within a string's `\(…)` is part of it)
const SWIFT_TOKENS = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|(#*)"""[\s\S]*?"""\1|"(?:\\\((?:"(?:\\.|[^"\\\r\n])*"|\([^()\r\n]*\)|[^()"\r\n])*\)|\\[\s\S]|[^"\\\r\n])*"/g;
// (a character is one, so a lifetime opens none; a string goes on over lines, a raw one ends at its own quote)
const RUST_TOKENS = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\br(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^'\r\n]+|\\'|[^'\\\r\n])'/g;

/// The same of a C, Objective-C or Java source: its string literals (`L"…"`, `@"…"` too), each on one line. A Swift or
/// a Rust one by its own tokens, a Rust one's test modules left out.
export function literalsOfC(source: string, rule: Rule = CJK_RULE, tokens: RegExp = C_TOKENS): string[] {
  const marked = markComment(rule);
  const markedBlock = markBlock(rule);
  const literals: ScannedLiteral[] = [];
  const comments: NonUiComment[] = [];
  const lineStarts = buildLineStarts(source);
  // (a comment, a string, a character: whichever opens first hides the others within it)
  for (const m of source.matchAll(tokens)) {
    const at = m.index;
    const end = at + m[0].length;
    const line = lineIndexAt(lineStarts, at);
    if (m[0][0] === "/") {
      if ((m[0][1] === "/" ? marked : markedBlock).test(m[0])) {
        const standalone = source.slice(lineStarts[line]!, at).trim() === "";
        comments.push({ line: standalone ? lineIndexAt(lineStarts, end - 1) : line, startOffset: at, standalone });
      }
    } else if (m[0][0] !== "'") {
      const text = m[0].replace(/^r?#*(?:"""|")|(?:"""|")#*$/g, "");
      literals.push({ startLine: line, endLine: lineIndexAt(lineStarts, end - 1), endOffset: end, entries: splitLiteralEntries(rule, source, lineStarts, at + m[0].indexOf(text), at + m[0].indexOf(text) + text.length) });
    }
  }
  return unexempted(literals, comments);
}

export const literalsOfSwift = (source: string, rule: Rule = CJK_RULE): string[] => literalsOfC(source, rule, SWIFT_TOKENS);

export function literalsOfRust(source: string, rule: Rule = CJK_RULE): string[] {
  // (the braces of the code alone: a string's and a comment's blanked, each in its place)
  const code = source.replace(RUST_TOKENS, (token) => token.replace(/[^\r\n]/g, " "));
  let kept = "";
  let from = 0;
  for (const m of code.matchAll(/#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g)) {
    if (m.index < from) continue;
    let to = m.index + m[0].length;
    for (let depth = 1; depth > 0 && to < code.length; to++) depth += code[to] === "{" ? 1 : code[to] === "}" ? -1 : 0;
    kept += source.slice(from, m.index);
    from = to;
  }
  return literalsOfC(kept + source.slice(from), rule, RUST_TOKENS);
}

/// Each line of the list: `<file>: <JSON of the literal line>`, sorted, a literal said twice listed twice.
export function listOf(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l !== "" && !l.startsWith("#"));
}

function tree(repoRoot: string, target: Target, rule: Rule = target.rule ?? CJK_RULE, inParts = false): string[] {
  if (target.parts !== undefined) {
    const { list, message, header } = target;
    const more = (target.files ?? []).map(({ dir, reads, rule: own }): Target => ({ dir, ...(own ? { rule: own } : {}), list, exts: [""], excludeDirs: [], reads, message, header }));
    return [...target.parts.map((name) => TARGETS[name]!), ...more].flatMap((part) => tree(repoRoot, part, part.rule ?? rule, true)).sort();
  }
  const out: string[] = [];
  const top = join(repoRoot, target.dir);
  // (a tree without one of a list's directories has nothing there to read; what the list says of it is then stale)
  if (inParts && !existsSync(top)) return out;
  for (const file of walk(top, target, top, []).sort()) {
    const path = relative(repoRoot, file).split(sep).join("/");
    const read = readFileSync(file, "utf8");
    const source = file.endsWith(".pion") ? (target.generated?.(relative(top, file).split(sep).join("/"), read) ?? read) : read;
    const found = file.endsWith(".pion") ? literalsOfPion(source, rule) : /\.(c|h|m|java)$/.test(file) ? literalsOfC(source, rule) : file.endsWith(".swift") ? literalsOfSwift(source, rule) : file.endsWith(".rs") ? literalsOfRust(source, rule) : /\.[jt]sx$/.test(file) ? literalsOfTsx(source, rule) : literalsOf(source, rule);
    for (const lit of found) out.push(`${path}: ${JSON.stringify(lit)}`);
  }
  return out.sort();
}

/// The list as written: its header, then its lines (none, and no blank line, for an empty one).
const written = (target: Target, lines: string[]) => target.header + (lines.length > 0 ? lines.join("\n") + "\n" : "");

const counts = (lines: string[]) => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());

function gitEnvFor(cwd: string, defaultRoot: string): NodeJS.ProcessEnv {
  return cwd === defaultRoot
    ? process.env
    : Object.fromEntries(Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)));
}

/// Resolve the baseline commit for checking that each allowlist only falls.
/// Accepts `--base <ref>` or a git range (`<left>..<right>` / `<left>...<right>`), computing merge-base
/// for ranges so un-rebased PR branches do not falsely fail when main shrinks the allowlist.
export function resolveBase(args: string[], cwd: string = root): string | null {
  const baseIdx = args.indexOf("--base");
  if (baseIdx >= 0) {
    const ref = args[baseIdx + 1]?.trim();
    if (!ref || ref.startsWith("-")) throw new Error("--base requires a git ref");
    return ref;
  }
  const range = args.find((a) => a.includes(".."));
  if (range === undefined) return null;
  const three = range.indexOf("...");
  const [left, right] =
    three >= 0 ? [range.slice(0, three) || "HEAD", range.slice(three + 3) || "HEAD"] : [range.slice(0, range.indexOf("..")) || "HEAD", range.slice(range.indexOf("..") + 2) || "HEAD"];
  const env = gitEnvFor(cwd, root);
  try {
    const mb = execFileSync("git", ["merge-base", left, right], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (mb !== "") return mb;
  } catch {
    // Fall back to `left` when merge-base is unavailable (e.g. shallow clone).
  }
  return left;
}

type Result = { code: number; stdout: string; stderr: string };

/// One target checked (or its list written: `--init`, `--update`) against the tree and the baseline commit.
function runTarget(name: string, target: Target, args: string[], base: string | null, repoRoot: string): Result {
  const LIST = target.list;
  const out: string[] = [];
  const err: string[] = [];
  const now = tree(repoRoot, target);
  const path = join(repoRoot, LIST);
  if (args.includes("--init")) {
    if (existsSync(path)) {
      err.push(`${LIST} is there: it only falls (--update)`);
      return { code: 1, stdout: "", stderr: err.join("\n") };
    }
    writeFileSync(path, written(target, now));
    out.push(`${LIST}: ${now.length} literals`);
    return { code: 0, stdout: out.join("\n"), stderr: "" };
  }
  if (!existsSync(path)) {
    err.push(`${name} words: ${LIST} is missing`);
    return { code: 1, stdout: "", stderr: err.join("\n") };
  }
  const allowed = listOf(readFileSync(path, "utf8"));
  const have = counts(now);
  const bad: string[] = [];
  // Taken one by one: a literal said more often than listed is a new one.
  const room = counts(allowed);
  for (const line of now) {
    const left = room.get(line) ?? 0;
    if (left > 0) room.set(line, left - 1);
    else bad.push(`${line}\n    ${target.message}`);
  }
  const gone = [...room.entries()].filter(([, left]) => left > 0).map(([line]) => line);
  if (args.includes("--update")) {
    const kept: string[] = [];
    const seen = new Map<string, number>();
    for (const line of allowed) {
      const k = (seen.get(line) ?? 0) + 1;
      seen.set(line, k);
      if (k <= (have.get(line) ?? 0)) kept.push(line);
    }
    writeFileSync(path, written(target, kept));
    out.push(`${LIST}: ${allowed.length} -> ${kept.length} literals`);
    if (bad.length > 0) {
      out.push(bad.join("\n"));
      return { code: 1, stdout: out.join("\n"), stderr: "" };
    }
    return { code: 0, stdout: out.join("\n"), stderr: "" };
  }
  const update = `node scripts/i18n-words.ts --target ${name} --update`;
  for (const line of gone) bad.push(`${line}\n    is in ${LIST} and not in the code any more: take it out (${update})`);
  // The list against the baseline commit: nothing listed anew.
  if (base !== null) {
    const env = gitEnvFor(repoRoot, root);
    try {
      execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: repoRoot, env, stdio: ["ignore", "ignore", "ignore"] });
    } catch {
      err.push(`${name} words: baseline commit "${base}" is not readable`);
      return { code: 1, stdout: "", stderr: err.join("\n") };
    }
    let hasBaseList = false;
    try {
      execFileSync("git", ["cat-file", "-e", `${base}:${LIST}`], { cwd: repoRoot, env, stdio: ["ignore", "ignore", "ignore"] });
      hasBaseList = true;
    } catch {
      // Base commit predates the list.
    }
    if (hasBaseList) {
      const was = listOf(execFileSync("git", ["show", `${base}:${LIST}`], { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      const before = counts(was);
      for (const [line, k] of counts(allowed)) {
        if (k > (before.get(line) ?? 0)) bad.push(`${line}\n    is listed anew in ${LIST}: it only falls`);
      }
    }
  }
  if (bad.length > 0) {
    err.push(`${name} words: ${bad.length} problem(s)\n${bad.join("\n")}`);
    return { code: 1, stdout: "", stderr: err.join("\n") };
  }
  return { code: 0, stdout: out.join("\n"), stderr: "" };
}

/// The targets `args` names (`--target <name>`, `--all`), each checked or its list written.
export function run(args: string[], repoRoot: string = root): Result {
  const at = args.indexOf("--target");
  const named = at >= 0 ? args[at + 1] : undefined;
  const all = args.includes("--all");
  const known = named !== undefined && Object.hasOwn(TARGETS, named);
  const fail = (message: string): Result => ({ code: 1, stdout: "", stderr: `${known ? named : "i18n"} words: ${message}` });
  if (!known && at >= 0) return fail(`--target requires one of ${Object.keys(TARGETS).join(", ")}${named === undefined || named.startsWith("-") ? "" : `, not "${named}"`}`);
  if (all && named !== undefined) return fail("--all and --target name the targets twice");
  if (!all && named === undefined) return fail("name a target with --target, or --all");
  if (all && args.includes("--init")) return fail("--init writes one list: name it with --target");
  let base: string | null = null;
  try {
    base = resolveBase(args, repoRoot);
  } catch (e) {
    return fail((e as Error).message);
  }
  const results = (all ? Object.keys(TARGETS) : [named!]).map((name) => runTarget(name, TARGETS[name]!, args, base, repoRoot));
  const joined = (texts: string[]) => texts.filter((t) => t !== "").join("\n");
  return {
    code: results.some((r) => r.code !== 0) ? 1 : 0,
    stdout: joined(results.map((r) => r.stdout)),
    stderr: joined(results.map((r) => r.stderr)),
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = run(process.argv.slice(2), root);
  if (res.stdout !== "") console.log(res.stdout);
  if (res.stderr !== "") console.error(res.stderr);
  process.exit(res.code);
}
