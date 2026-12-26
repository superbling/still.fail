// The Node station is gone: the Pion station is the one there is. Nothing is put back in its place (`GONE`), and no code
// here imports from there, reads it or puts a path into it together. A comment, a test's title and a fixture's words may
// still say what was there: it stays the reference, in the history (the root AGENTS.md).
//
// JavaScript and TypeScript are read token by token: each string, whole or put together (`+`, `${…}`, `join`, `resolve`,
// `new URL`, a constant) as far as the text says it. Of any other language's file, each string whole. Of what names a
// path bare (a shell, a workflow, a list), each path. None of them in a comment.
// Each is taken from where the text says it is: a module from beside its file, what `import.meta` begins from there.
// Where it does not say (the directory a program runs in, a variable), from the root and from beside its file. A path
// that ends as such a one does in another directory (`pion/station/…`) is that directory's.
// scripts/check.sh runs this for every change, before any package is installed (so it takes none), on a whole
// checkout: a sparse one, whose missing files would pass unread, is refused.
// Prints each line that is not so, and fails then.
//   node scripts/station-support-apart.ts
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

/// (put together here: this file is one of those looked at)
export const GONE = ["station", "src"].join("/");
/// The files read as code, by their name's end.
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/// What names a path bare: a shell, a workflow, a list, a patch, and a file whose name has no end (a script, a Dockerfile).
const BARE = /(?:^|\/)(?:[^./]+|[^/]*\.(?:sh|ya?ml|ps1|cmd|patch|allow|service|timer|conf|gitignore|gitattributes))$/;
/// What is words alone. The paths an AGENTS.md names are held to what is there by scripts/agents-paths.ts.
const WORDS = /\.md$/;
/// The paths there a file names of the history, each a string that nothing loads or reads, and why. Any other it names is
/// held as anywhere.
export const HISTORY: Record<string, { paths: string[]; why: string }> = {
  "test/changelog-entries.test.ts": { paths: [`${GONE}/slack/files.ts`, `${GONE}/x.ts`], why: "a release's notes say the parts of commits made while the Node station was there" },
};

/// What is wrong in the tracked files under `root`, a line each.
export function wrongs(root: string): string[] {
  /// What `git` says, a file each; `grep` answers 1 where it finds none.
  const git = (...args: string[]): string[] => {
    const { status, stdout, stderr, error } = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    if (error || (status !== 0 && !(args[0] === "grep" && status === 1))) throw error ?? new Error(`git ${args.join(" ")}: ${stderr}`);
    return stdout.split("\0").filter(Boolean);
  };
  const listed = git("ls-files", "-v", "-z").map((line) => ({ absent: /^s$/i.test(line[0]!), file: line.slice(2) }));
  const sparse = listed.filter(({ absent, file }) => absent && !WORDS.test(file));
  if (sparse.length > 0) return [`${sparse[0]!.file}: not checked out (${sparse.length} such files): run this on a whole checkout`];

  const wrong = listed.filter(({ file }) => file.startsWith(`${GONE}/`)).map(({ file }) => `${file}: the Node station is gone: nothing goes back there`);
  if (wrong.length === 0 && existsSync(join(root, GONE))) wrong.push(`${GONE}: still there: take away what is left of the Node station`);
  const code = git("grep", "-lzIw", "src", "--", "*.ts", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs", "*.tsx", "*.jsx");
  // (of the others, those with a line that says both, and those beside it, where `src` is enough)
  const other = [...git("grep", "-lzIF", "-e", "station", "--and", "-e", "src"), ...git("grep", "-lzIw", "src", "--", "station")].filter((file) => !CODE.test(file) && !WORDS.test(file));
  for (const file of [...new Set([...code, ...other])].sort()) {
    if (file.startsWith(`${GONE}/`)) continue;
    const text = readFileSync(join(root, file), "utf8");
    for (const { at, path, plain } of into(file, text)) {
      if (plain && HISTORY[file]?.paths.includes(path)) continue;
      wrong.push(`${file}:${text.slice(0, at).split("\n").length}: names ${path}, which went with the Node station`);
    }
  }
  return wrong;
}

/// A place that names a path into it: its index, and the path from the root. `plain`: a string that is that path from
/// the root, which nothing here loads or reads.
export type Named = { at: number; path: string; plain?: boolean };

/// Each place of `text`, `file`'s, that names a path into it. A first look passes over most files, which hold no such
/// thing however it is written (but a name itself put together, `"s" + "rc"`): of code outside station/, the two names
/// each a part of a path; of the rest, both in one word, in quotes where the language has any.
export function into(file: string, text: string): Named[] {
  const beside = file.startsWith("station/");
  if (CODE.test(file)) {
    if (!/["'`}/\\]src["'`/\\$?#]/.test(text) || !(beside || /["'`}/\\](?<!pion[\\/]{1,2})station["'`/\\$?#]/.test(text))) return [];
    return readInto(file, text);
  }
  if (!beside && !(BARE.test(file) ? /station[\\/]+(?:\S*\.[\\/]+)?src(?![\w-])/ : /["'][^\s"'`]*station[\\/]+(?:[^\s"'`]*\.[\\/]+)?src(?![\w-])/).test(text)) return [];
  const said = BARE.test(file) ? pathsOf(file, text) : stringsOf(file, text);
  return said.flatMap(({ at, value }) => {
    const path = placed(value, ["/", posix.dirname(file)]);
    return path === undefined ? [] : [{ at, path }];
  });
}

/// `path` from the root, where it is in it from one of `bases`, directories from the root: its `.`, `..` and `\` read.
/// `/` is the root with nothing above it, for a path whose `..` go up from no directory the text says; one that begins
/// with `/` goes on from what is not said, and is taken from there alone.
function placed(path: string, bases: string[]): string | undefined {
  const written = path.replaceAll("\\", "/").replace(/[?#].*$/s, "");
  return (written.startsWith("/") ? bases.slice(0, 1) : bases)
    .map((base) => posix.join(base, written).replace(/^\//, ""))
    .find((whole) => `${whole}/`.startsWith(`${GONE}/`));
}

/// The paths a shell, a workflow or a list names outside a comment: what stands between the marks a path has none of,
/// what a variable before it holds left out.
function pathsOf(file: string, text: string): { at: number; value: string }[] {
  const found: { at: number; value: string }[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    const said = line.slice(0, /(?:^|\s)#/.exec(line)?.index);
    for (const m of said.matchAll(/(?:\$env:\w+|\$\w+|%\w+%)?(?:\*\*[\\/])?([^\s"'`,;:=(){}<>|&[\]$%^!+@~]+)/g)) {
      const value = file.endsWith(".patch") ? m[1]!.replace(/^[ab]\//, "") : m[1]!;
      if (/[\\/]/.test(value)) found.push({ at: start + m.index, value });
    }
    start += line.length + 1;
  }
  return found;
}

/// How a language says a comment, by its files' ends: any other as C does.
const COMMENTS: [file: RegExp, comment: string][] = [
  [/\.(?:py|toml|lock|rb|cfg|pro|example)$/, String.raw`#[^\n]*`],
  [/\.(?:lean|sql)$/, String.raw`--[^\n]*|\/-[\s\S]*?-\/|\/\*[\s\S]*?\*\/`],
  [/\.(?:html|xml|svg|plist)$/, String.raw`<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|(?<=^\s*)\/\/[^\n]*`],
];
/// Whose `'` begins a string, and not a letter or a lifetime.
const SINGLE = /\.(?:py|toml|lock|rb|cfg|pro|example|sql|html|xml|svg|plist|css|jsonc?|txt)$/;

/// The strings of a file of another language, its comments passed over: each that is one word, and each such a string
/// holds in quotes of its own (JSON written in a string).
function stringsOf(file: string, text: string): { at: number; value: string }[] {
  const comment = COMMENTS.find(([files]) => files.test(file))?.[1] ?? String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`;
  const single = SINGLE.test(file) ? String.raw`'(?:\\[^\n]|[^'\\\n])*'` : String.raw`'(?:\\[^\n']+|\\'|[^'\\\n])'`;
  // (three quotes hold words over several lines, Python's notes among them)
  const all = new RegExp(String.raw`${comment}|"""[\s\S]*?"""|'''[\s\S]*?'''|\br(#*)"([\s\S]*?)"\1|"((?:\\[^\n]|[^"\\\n])*)"|(${single})`, "gm");
  const found: { at: number; value: string }[] = [];
  for (const m of text.matchAll(all)) {
    const read = (value: string) => value.replace(/\\(.)/gs, (_, c: string) => (c === "\\" ? "/" : /[ntr]/.test(c) ? " " : c));
    const value = m[2] ?? (m[3] !== undefined ? read(m[3]) : m[4] !== undefined ? read(m[4].slice(1, -1)) : undefined);
    if (value === undefined) continue;
    const words = /["']/.test(value) ? [...value.matchAll(/(["'])([^"'\s]+)\1/g)].map((inner) => inner[2]!) : [value];
    for (const one of words) if (!/\s/.test(one)) found.push({ at: m.index, value: one });
  }
  return found;
}

/// What reads or lists the file its first argument names, by its name alone (`fs.` before it or not).
const READS = new Set(["readFile", "readdir", "exists", "stat", "lstat", "access", "copyFile", "cp", "open", "opendir", "realpath", "readlink"]
  .flatMap((name) => [name, `${name}Sync`]).concat("createReadStream"));

/// A path as far as the text says it: from the repository's root (`root`), from a place it does not say (`somewhere`:
/// a variable of another file, an argument), or as it is written, from where the program runs (`written`).
/// `cut`: more follows that the text does not say. `less`: the text says more, which is not read here.
type Said = { from: "root" | "somewhere" | "written"; path: string; cut?: boolean; less?: boolean };
/// What begins a URL of another place than these files.
const ELSEWHERE = /^(?!file:)[a-z][a-z\d+.-]*:\/\//i;

/// A word, a string (its `value`), a template (what is written of it, and the tokens of each `${…}`), a number, a
/// regular expression, or a mark. `mate`: a bracket's other half, by its index.
type Token = { kind: "word" | "text" | "template" | "value" | "mark"; text: string; at: number; line: boolean; value: string; written: string[]; inner: Token[][]; mate: number };

/// Words an expression may follow, where a `/` begins a regular expression.
const BEFORE = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "do", "else", "await", "yield", "instanceof"]);
/// Words that begin no value of their own.
const NO_VALUE = new Set([...[...BEFORE].filter((word) => word !== "of"), "function", "class", "const", "let", "var", "if", "while", "for", "switch", "export", "default", "extends"]);

/// What `text` says from `from` on, up to its end or the `}` that closes the template's `${` it is read for. (Written
/// here and not taken from TypeScript: scripts/check.sh runs this where no package is installed.)
function tokensOf(text: string, from = 0, inTemplate = false): { tokens: Token[]; end: number } {
  const tokens: Token[] = [];
  const open: number[] = [];
  let i = from;
  let line = false;
  const add = (kind: Token["kind"], at: number, end: number, more: Partial<Token> = {}) => {
    tokens.push({ kind, text: text.slice(at, end), at, line, value: "", written: [], inner: [], mate: -1, ...more });
    line = false;
    i = end;
  };
  /// The character at `i`, a `\` before it read; and past it.
  const letter = (): string => {
    if (text[i] !== "\\") return text[i++]!;
    const code = /^(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\})/.exec(text.slice(i + 1, i + 11));
    if (code) {
      i += 1 + code[0].length;
      const point = Number.parseInt((code[1] ?? code[2] ?? code[3])!, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }
    const c = text[i + 1] ?? "";
    i += 2;
    return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "" } as Record<string, string>)[c] ?? c;
  };
  while (i < text.length) {
    const c = text[i]!;
    const at = i;
    if (/\s/.test(c)) {
      line ||= c === "\n";
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      line ||= text.slice(i, end < 0 ? text.length : end).includes("\n");
      i = end < 0 ? text.length : end + 2;
    } else if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < text.length && text[i] !== c && text[i] !== "\n") value += letter();
      add("text", at, Math.min(text.length, i + (text[i] === c ? 1 : 0)), { value });
    } else if (c === "`") {
      const written = [""];
      const inner: Token[][] = [];
      // (which takes a `\` as it is written)
      const raw = tokens.at(-1)?.text === "raw" && tokens.at(-2)?.text === "." && tokens.at(-3)?.text === "String";
      i++;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "$" && text[i + 1] === "{") {
          const one = tokensOf(text, i + 2, true);
          inner.push(one.tokens);
          written.push("");
          i = one.end + 1;
        } else written[written.length - 1] += raw && text[i] === "\\" ? text.slice(i, i += 2) : letter();
      }
      add("template", at, Math.min(text.length, i + 1), { written, inner });
    } else if (/[\p{L}_$#]/u.test(c)) {
      add("word", at, at + /^[\p{L}\p{N}_$#]+/u.exec(text.slice(at, at + 256))![0].length);
    } else if (/[0-9]/.test(c)) {
      add("value", at, at + /^[\w.]+/.exec(text.slice(at, at + 256))![0].length);
    } else {
      const last = tokens.at(-1);
      if (c === "/") {
        // (after a value it divides; `</` closes a tag; `if (…) /a/` begins one)
        const ends = last !== undefined && (last.kind === "word" ? !BEFORE.has(last.text) : last.kind !== "mark" || last.text === "]" || last.text === "++" || last.text === "--"
          || (last.text === ")" && !/^(?:if|while|for|with)$/.test(tokens[last.mate - 1]?.text ?? "")));
        const written = ends || last?.text === "<" ? null : /^\/(?:[^\/\\\[\n]|\\[^\n]|\[(?:[^\]\\\n]|\\[^\n])*\])+\/\w*/.exec(text.slice(at, at + 4096));
        if (written) {
          add("value", at, at + written[0].length);
          continue;
        }
      }
      if (inTemplate && c === "}" && open.length === 0) return { tokens, end: i };
      const two = text.slice(i, i + 2);
      add("mark", at, at + (two === "=>" || two === "++" || two === "--" || (two === "?." && !/[0-9]/.test(text[i + 2] ?? "")) ? 2 : 1));
      if (c === "(" || c === "[" || c === "{") open.push(tokens.length - 1);
      if (c === ")" || c === "]" || c === "}") {
        const mate = open.pop();
        if (mate !== undefined) [tokens[mate]!.mate, tokens.at(-1)!.mate] = [tokens.length - 1, mate];
      }
    }
  }
  return { tokens, end: i };
}

/// The tokens `a` to `b` (that one not) of a list.
type Range = { list: Token[]; a: number; b: number };
/// What a value is begun by and what is asked of it, one after the other: `path.posix.join(a)[0]!`. `next`: the token
/// after it.
type Value = { at: number; next: number } & (
  | { is: "token"; token: Token }
  | { is: "inside"; range: Range }
  | { is: "listed"; range: Range }
  | { is: "member"; of: Value; name: string }
  | { is: "asserted"; of: Value }
  | { is: "indexed"; of: Value; range: Range }
  | { is: "called"; of: Value; args: Range[]; range: Range }
  | { is: "made"; of: Value; args: Range[]; range: Range }
);

/// `range` at each `mark` that stands in none of its brackets.
function split(range: Range, mark: string): Range[] {
  const parts: Range[] = [];
  let a = range.a;
  for (let i = a; i < range.b; i++) {
    const token = range.list[i]!;
    if (token.kind === "mark" && token.text === mark) {
      parts.push({ list: range.list, a, b: i });
      a = i + 1;
    } else if (token.mate > i) i = token.mate;
  }
  return a < range.b ? [...parts, { list: range.list, a, b: range.b }] : parts;
}

const isMark = (token: Token | undefined, ...texts: string[]) => token?.kind === "mark" && texts.includes(token.text);
const isWord = (token: Token | undefined, ...texts: string[]) => token?.kind === "word" && (texts.length === 0 || texts.includes(token.text));

/// The token after the types a call is given (`f<A, B>(`), `i` being their `<`; `i` itself where they are none.
function pastTypes(list: Token[], i: number, end: number): number {
  let depth = 0;
  for (let j = i; j < end; j++) {
    const token = list[j]!;
    if (isMark(token, "<")) depth++;
    else if (isMark(token, ">")) {
      if (--depth === 0) return isMark(list[j + 1], "(") ? j + 1 : i;
    } else if (isMark(token, ";", "+", ")", "]", "}")) return i;
    else if (token.mate > j) j = token.mate;
  }
  return i;
}

/// The value that begins at `i`, as far as it goes before `end`; none where none does.
function valueAt(list: Token[], i: number, end: number, plain = false): Value | undefined {
  const first = list[i];
  if (first === undefined || i >= end) return;
  const inside = (open: number): Range => ({ list, a: open + 1, b: Math.min(list[open]!.mate < 0 ? end : list[open]!.mate, end) });
  let value: Value;
  if (isWord(first, "new") && !isMark(list[i + 1], ".")) {
    const of = valueAt(list, i + 1, end, true);
    if (of === undefined) return;
    const open = isMark(list[of.next], "<") ? pastTypes(list, of.next, end) : of.next;
    const range = open < end && isMark(list[open], "(") ? inside(open) : { list, a: open, b: open };
    value = { is: "made", at: i, next: range.a > open ? range.b + 1 : open, of, args: split(range, ","), range };
  } else if (isMark(first, "(")) {
    value = { is: "inside", at: i, range: inside(i), next: inside(i).b + 1 };
  } else if (isMark(first, "[")) {
    value = { is: "listed", at: i, range: inside(i), next: inside(i).b + 1 };
  } else if (first.kind === "mark" || (isWord(first) && NO_VALUE.has(first.text)) || (isWord(first, "of") && isMark(list[i + 1], "["))) return;
  else value = { is: "token", at: i, token: first, next: i + 1 };
  for (;;) {
    const n: number = value.next;
    const token: Token | undefined = list[n];
    if (token === undefined || n >= end) return value;
    if (isMark(token, ".", "?.") && isWord(list[n + 1])) value = { is: "member", at: i, of: value, name: list[n + 1]!.text, next: n + 2 };
    else if (token.kind === "template" && value.is === "member" && value.name === "raw") value = { is: "token", at: i, token, next: n + 1 };
    else if (isMark(token, "[") || (isMark(token, "?.") && isMark(list[n + 1], "["))) {
      const range = inside(token.text === "[" ? n : n + 1);
      value = { is: "indexed", at: i, of: value, range, next: range.b + 1 };
    } else if (isMark(token, "!") && !isMark(list[n + 1], "=")) value = { is: "asserted", at: i, of: value, next: n + 1 };
    else {
      const open = isMark(token, "<") ? pastTypes(list, n, end) : isMark(token, "?.") ? n + 1 : n;
      if (plain || !isMark(list[open], "(")) return value;
      const range = inside(open);
      value = { is: "called", at: i, of: value, args: split(range, ","), range, next: range.b + 1 };
    }
  }
}

/// The constants of `list`, by name, each with what it is; null where a name is declared more than once, or is what a
/// function is given or a variable. Those in a template's `${…}` too. `heads`: the `(` of what each function is given.
function constantsOf(list: Token[], heads: Set<Token>, constants = new Map<string, Range | null>()): Map<string, Range | null> {
  const put = (name: string, range: Range | null) => constants.set(name, constants.has(name) ? null : range);
  /// Where what begins at `i` ends: at a `,`, a `;`, a bracket's end, or a line's that nothing goes on from.
  const endOf = (i: number): number => {
    for (let j = i; j < list.length; j++) {
      const token = list[j]!;
      if (isMark(token, ",", ";", ")", "]", "}")) return j;
      const before = list[j - 1]!;
      const over = before.kind !== "mark" ? !(before.kind === "word" && BEFORE.has(before.text)) : isMark(before, ")", "]", "}", "!");
      if (j > i && token.line && over && (token.kind === "word" ? !isWord(token, "as", "satisfies", "in", "instanceof") : token.kind !== "mark" && token.kind !== "template" || isMark(token, "{"))) return j;
      if (token.mate > j) j = token.mate;
    }
    return list.length;
  };
  const given = (open: number) => {
    heads.add(list[open]!);
    for (const { a, b } of split({ list, a: open + 1, b: list[open]!.mate }, ",")) {
      let i = a;
      while (isMark(list[i], ".") || (isWord(list[i], "public", "private", "protected", "readonly", "override") && isWord(list[i + 1]))) i++;
      if (isWord(list[i]) && (i + 1 >= b || isMark(list[i + 1], ":", "=", "?"))) put(list[i]!.text, null);
    }
  };
  for (const [i, token] of list.entries()) {
    for (const inner of token.inner) constantsOf(inner, heads, constants);
    if (isWord(token, "const", "let", "var") && !isMark(list[i - 1], ".", "?.")) {
      for (let n = i + 1; n < list.length;) {
        const name = list[n]!;
        let equals = n + 1;
        // (`{ a, b }` gives none of these; a type before the `=`)
        if (name.mate > n) equals = name.mate + 1;
        else if (name.kind !== "word") break;
        if (isMark(list[equals], "!")) equals++;
        if (isMark(list[equals], ":")) while (equals < list.length && !isMark(list[equals], "=", ";", ")") && !isWord(list[equals], "of")) equals = Math.max(list[equals]!.mate, equals) + 1;
        const has = isMark(list[equals], "=");
        const end = has ? endOf(equals + 1) : equals;
        if (name.kind === "word") put(name.text, has && token.text === "const" ? { list, a: equals + 1, b: end } : null);
        if (!isMark(list[end], ",")) break;
        n = end + 1;
      }
    } else if (token.kind === "word" && isMark(list[i + 1], "=>")) put(token.text, null);
    else if (isMark(token, "(") && token.mate > i) {
      const before = list[i - 1];
      const after = list[token.mate + 1];
      const called = isWord(before) && !isWord(before, "if", "while", "for", "switch", "with");
      if (isMark(after, "=>") || (called && isMark(after, "{")) || isWord(before, "function") || isWord(list[i - 2], "function")) given(i);
      else if (isMark(after, ":")) {
        // What a function answers is said before its `=>` or its body: `(a): string => …`, `one(a): string {`.
        const method = called && (list[i - 2] === undefined || isMark(list[i - 2], "{", "}", ";", ",", "*") || isWord(list[i - 2], "async", "private", "public", "protected", "static", "override", "get", "set"));
        let j = token.mate + 2;
        for (let angles = 0; j < list.length && !isMark(list[j], "=>", ";", "=", ")", "]", "}"); j = Math.max(list[j]!.mate, j) + 1) {
          if (isMark(list[j], "<")) angles++;
          else if (isMark(list[j], ">")) angles--;
          else if (angles === 0 && (isMark(list[j], ",", "?") || (method && isMark(list[j], "{") && j > token.mate + 2))) break;
        }
        if (isMark(list[j], "=>") || (method && isMark(list[j], "{"))) given(i);
      }
    }
  }
  return constants;
}

/// Each place of JavaScript or TypeScript that names a path into it, whole or put together.
function readInto(file: string, text: string): Named[] {
  const { tokens } = tokensOf(text);
  const here = posix.dirname(file);
  const heads = new Set<Token>();
  const constants = constantsOf(tokens, heads);
  /// The name something is called by: `join`, or that of `path.join`.
  const called = (value: Value): string => (value.is === "token" && value.token.kind === "word" ? value.token.text : value.is === "member" ? value.name : "");
  const somewhere: Said = { from: "somewhere", path: "" };
  const unread: Said = { ...somewhere, less: true };
  /// `parts` one after the other, `between` them: up to the first whose words the text does not say, and from somewhere
  /// after a first whose end it does not say.
  const together = ([first = somewhere, ...rest]: Said[], between: string): Said => {
    const whole = { ...(first.cut ? unread : first) };
    for (const part of rest) {
      if (part.from === "written") whole.path += between + part.path;
      if (part.from !== "written" || part.cut) return { ...whole, cut: true };
    }
    return whole;
  };
  /// What an expression says: values, `+` between them, and maybe the type it is taken `as`.
  const said = ({ list, a, b }: Range, seen: string[] = []): Said => {
    const parts: Said[] = [];
    for (let i = a; i < b;) {
      const value = valueAt(list, i, b);
      if (value === undefined) return parts.length === 0 ? unread : together([...parts, unread], "");
      parts.push(saidOf(value, seen));
      const next = list[value.next];
      if (value.next >= b || isWord(next, "as", "satisfies")) break;
      if (isMark(next, "*", "/", "%", "++", "--")) return together([...parts.slice(0, -1), unread], "");
      if (!isMark(next, "+")) return unread;
      i = value.next + 1;
    }
    return parts.length === 1 ? parts[0]! : together(parts, "");
  };
  const saidOf = (value: Value, seen: string[]): Said => {
    const of = (range: Range | undefined) => (range === undefined ? somewhere : said(range, seen));
    if (value.is === "asserted") return saidOf(value.of, seen);
    if (value.is === "inside") return of(value.range);
    if (value.is === "token") {
      const { kind, text: name, value: written } = value.token;
      if (kind === "text") return { from: "written", path: written };
      if (kind === "template") {
        const [head, ...rest] = value.token.written.map((path): Said => ({ from: "written", path }));
        const parts = value.token.inner.flatMap((list, n) => [said({ list, a: 0, b: list.length }, seen), rest[n]!]);
        return parts.length === 0 ? head! : together(head!.path === "" ? parts : [head!, ...parts], "");
      }
      if (name === "__dirname") return { from: "root", path: here };
      const constant = kind === "word" && !seen.includes(name) ? constants.get(name) : undefined;
      return constant ? said(constant, [...seen, name]) : somewhere;
    }
    if (value.is === "member") {
      if (value.of.is === "member" && value.of.name === "meta" && called(value.of.of) === "import") {
        if (value.name === "dirname") return { from: "root", path: here };
        if (value.name === "url" || value.name === "filename") return { from: "root", path: file };
      }
      return value.name === "href" || value.name === "pathname" ? saidOf(value.of, seen) : somewhere;
    }
    if (value.is === "indexed" || value.is === "listed") return somewhere;
    const name = called(value.of);
    if (value.is === "made") {
      if (name !== "URL") return somewhere;
      const [path, base] = [of(value.args[0]), of(value.args[1])];
      if (value.args.length === 1 || path.from !== "written" || ELSEWHERE.test(path.path)) return path;
      if (ELSEWHERE.test(base.path)) return { ...base, cut: true };
      if (base.from !== "root" || base.cut) return { ...path, from: "somewhere", less: true };
      // (from the directory a URL's last `/` ends, which one that ends in `..` has too)
      return { ...path, from: "root", path: posix.join(base.path.endsWith("/") ? base.path : posix.dirname(base.path), path.path.replace(/(?<=^|\/)\.\.?$/, "$&/")) };
    }
    if (name === "join" || name === "resolve") {
      // (`words.join("/")` is no path's)
      if (value.of.is === "member" && !/^(?:path|posix|win32)$/.test(called(value.of.of))) return somewhere;
      return together(value.args.map(of), "/");
    }
    if (name === "fileURLToPath" || name === "pathToFileURL" || name === "realpathSync" || name === "normalize") return of(value.args[0]);
    if (name === "dirname") {
      const inner = of(value.args[0]);
      return inner.from === "root" && !inner.cut ? { from: "root", path: posix.dirname(posix.normalize(inner.path)) } : somewhere;
    }
    return somewhere;
  };

  const found: Named[] = [];
  const put = (at: number, path: string | undefined, plain = false): boolean => {
    if (path !== undefined) found.push({ at, path, plain });
    return path !== undefined;
  };
  /// What is said, from where it is: from `bases` as it is written, from the root alone past what the text does not say.
  const looked = (at: number, whole: Said, bases = ["/", here]): boolean =>
    put(at, whole.from === "root" ? placed(whole.path, ["."]) : whole.from === "somewhere" ? placed(`./${whole.path}`, ["/"]) : placed(whole.path, bases));
  /// Whether its strings are no paths by themselves: they are the parts of one path, and not of words or `--name=` too,
  /// or of a URL of no file here.
  const decides = (whole: Said) => ELSEWHERE.test(whole.path) || !(whole.cut || whole.less || /[\s=:]/.test(whole.path));
  /// A module's name: one that begins with `.` from beside the file, and nowhere else.
  const moduleOf = (whole: Said): Said => (whole.from === "written" && /^\.{1,2}(?:[\\/]|$)/.test(whole.path) ? { ...whole, from: "root", path: posix.join(here, whole.path.replaceAll("\\", "/")) } : whole);
  /// A string, or a piece of a template after its first (`bases` the root alone): such a path whole, and no words.
  const literal = (at: number, path: string, bases = ["/", here], plain = false): boolean => !/\s/.test(path) && put(at, placed(path, bases), plain && path.startsWith(`${GONE}/`));

  /// Each value of `range`, what `+` puts together as one. `decided`: its own strings were looked at, as the path they say.
  const visit = ({ list, a, b }: Range, decided = false): void => {
    for (let i = a; i < b;) {
      const first = valueAt(list, i, b);
      if (first === undefined) {
        i++;
        continue;
      }
      const parts = [first];
      for (let n = first.next; n + 1 < b && isMark(list[n], "+"); n = parts.at(-1)!.next) {
        const more = valueAt(list, n + 1, b);
        if (more === undefined) break;
        parts.push(more);
      }
      i = parts.at(-1)!.next;
      const at = list[first.at]!.at;
      const loaded = isWord(list[first.at - 1], "from", "import");
      const whole = parts.length > 1 || loaded || (first.is === "token" && first.token.kind === "template") ? said({ list, a: first.at, b: i }) : undefined;
      const one = whole && (loaded ? moduleOf(whole) : whole);
      if (one && !decided && !/\s/.test(one.path) && looked(at, one)) continue;
      for (const part of parts) visitValue(list, part, decided || (one !== undefined && decides(one)), parts.length === 1);
    }
  };
  const visitValue = (list: Token[], value: Value, decided = false, alone = false): void => {
    if (value.is === "token") {
      const { kind, at, value: written, written: pieces, inner } = value.token;
      if (!decided && kind === "text") literal(at, written, undefined, alone);
      if (!decided && kind === "template") pieces.some((piece, n) => literal(at, piece, n === 0 ? undefined : ["/"]));
      return inner.forEach((one) => visit({ list: one, a: 0, b: one.length }));
    }
    // (`open(name) {` and `open(name: string)` say what is called so, and call nothing)
    const calls = value.is === "called" && !heads.has(list[value.range.a - 1]!) && !value.args.some(({ a }) => isWord(list[a]) && (isMark(list[a + 1], ":") || (isMark(list[a + 1], "?") && isMark(list[a + 2], ":"))));
    if ((calls || value.is === "made") && value.args[0]) {
      const name = called(value.of);
      const at = list[value.at]!.at;
      const [arg, ...others] = value.args;
      /// The place looked at, or its strings by themselves.
      const done = (whole: Said, ranges: Range[], bases?: string[]): void => {
        if (looked(at, whole, bases)) return;
        for (const range of ranges) visit(range, decides(whole));
        visitValue(list, value.of);
      };
      if (value.is === "made") {
        if (name === "URL") return done(saidOf(value, []), value.args);
      } else if (LOADS(value.of)) return done(moduleOf(said(arg!)), [arg!]), others.forEach((range) => visit(range));
      else if (name === "join" || name === "resolve") return done(saidOf(value, []), value.args);
      // (a file under station/ is read from there too, where its tests run)
      else if (READS.has(name)) return done(said(arg!), [arg!], file.startsWith("station/") ? ["/", here, "station"] : undefined), others.forEach((range) => visit(range));
    }
    if ("of" in value) visitValue(list, value.of);
    if ("range" in value) visit(value.range);
  };
  /// `import`, `require`, and the `resolve` of either.
  const LOADS = (of: Value): boolean => /^(?:import|require)$/.test(of.is === "token" ? called(of) : "")
    || (of.is === "member" && of.name === "resolve" && (called(of.of) === "require" || (of.of.is === "member" && of.of.name === "meta" && called(of.of.of) === "import")));
  visit({ list: tokens, a: 0, b: tokens.length });
  return found;
}

if (import.meta.main) {
  const wrong = wrongs(resolve(import.meta.dirname, ".."));
  for (const line of wrong) console.log(line);
  if (wrong.length > 0) process.exit(1);
}
