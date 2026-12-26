// No way into a station from outside (the root AGENTS.md): every socket the station's native parts and the cloud
// listen on is this machine's own, and no tunnel is named there. Each call that opens a listening socket is read with
// its arguments, never matched by a word somewhere on its line. TypeScript and JavaScript are read by TypeScript's
// parser: an argument is what it is written as, or what the nearest const or function of its name says, scope by scope
// outward from where it is read (a parameter typed as a function is one); anything else (a parameter, an import, a
// member, a spread, a destructured or loop's or catch's binding, two declarations of the name in one scope) is not
// known to be this machine's, and fails.
// - `.listen(…)` (`["listen"](…)` too): an object's `host` is the literal "127.0.0.1", "::1" or "localhost", or it has
//   `fd`, `path` or `handle` (the launcher's descriptor, a Unix socket); a port's host is the next argument, that
//   literal (whatever the port is). No host at all is every interface's, as is "0.0.0.0" or "::". A string first argument is a Unix socket's
//   path; a function, an event's `listen(f)`. A local socket whose path or options cannot be read here says why with
//   `local-listen: <reason>` in a comment on the call's first line. `this.listen(…)` in a class with its own `listen`
//   method, and `x.listen(…)` on an object the file makes of a class of these roots that has one, are that method's,
//   read where it is.
// - `new WebSocketServer({…})`: `noServer: true` or a `server` it shares, else the same host as `.listen`.
// - `Deno.serve`/`Bun.serve`/`Bun.listen`: a `hostname` of those literals, or a Unix socket (`path`, `unix`) or `fd`.
// - A UDP socket's `.bind(…)` in a file that imports node:dgram: the same host rule (`address`). A LAN discovery that
//   must take replies from the LAN (an mDNS query's unicast answers) says so on that line alone with `local-discovery:`.
// - Rust's `TcpListener/UdpSocket::bind` (std, tokio): the address holds a loopback literal ("127.0.0.1…", "[::1]…",
//   "localhost…", `Ipv4Addr::LOCALHOST`, `Ipv6Addr::LOCALHOST`); `#[cfg(test)]` (or `all(test, …)`) mod blocks are
//   tests'.
// - Swift and C `bind(` takes a `sockaddr_un` on its line.
// Tunnel names are matched in every text file of these roots (docs and configs too, not the tests), whitespace made one
// space, as words. A bare `bore` is an English word: only its forms that name the tunnel (`bore.pub`, `bore local`,
// `bore server`, `ekzhang/bore`) count.
//   node scripts/check-listeners.ts          (prints each call that is not this machine's, and fails then)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { BindingName, CallExpression, Expression, NewExpression, Node, ObjectLiteralExpression } from "typescript";

export const ROOTS = ["station/native", "cloud/src"];

export type Hit = { file: string; line: number; why: string };

/// The text with its comments blanked to spaces (strings kept, lines kept where they are).
export function stripComments(text: string, blankStrings = false): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") { out += " "; i++; }
    } else if (c === "/" && n === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) { out += text[i] === "\n" ? "\n" : " "; i++; }
      if (i < text.length) { out += "  "; i += 2; }
    } else if (c === '"' || c === "'" || c === "`") {
      out += c; i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") { out += blankStrings ? "  " : text[i]! + (text[i + 1] ?? ""); i += 2; continue; }
        if (c !== "`" && text[i] === "\n") break;
        out += blankStrings && text[i] !== "\n" ? " " : text[i]; i++;
      }
      if (i < text.length && text[i] === c) { out += c; i++; }
    } else { out += c; i++; }
  }
  return out;
}

/// The arguments of the call whose `(` is at `open`, split at their top level, and where its `)` is.
export function callArgs(text: string, open: number): { args: string[]; end: number } | null {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") { cur += text[++i] ?? ""; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; if (depth === 1 && c === "(") continue; }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) { if (cur.trim() !== "") args.push(cur.trim()); return { args, end: i }; }
    }
    if (c === "," && depth === 1) { args.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  return null;
}

const short = (args: string[]) => { const s = args.join(", ").replace(/\s+/g, " "); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };
const lineAt = (text: string, at: number) => text.slice(0, at).split("\n").length;

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
/** TypeScript's parser (the repository's devDependency, as scripts/i18n-words.ts loads it). */
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

const LOCAL_NAMES = new Set(["127.0.0.1", "::1", "localhost"]);

/// What an argument is, as far as this file says: a function, a number, a string, an object literal, or not known.
type Value =
  | { kind: "fn" }
  | { kind: "number" }
  | { kind: "string"; text: string }
  | { kind: "object"; node: ObjectLiteralExpression }
  | { kind: "new"; name: string }
  | { kind: "unknown" };

/// The classes a source declares with a `listen(` method of their own (whose calls inside are read where they are).
export function listenClasses(raw: string): string[] {
  const ts = typescript();
  const sf = ts.createSourceFile("x.ts", raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: Node): void => {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name && node.members.some((m) => ts.isMethodDeclaration(m) && m.name.getText(sf) === "listen")) out.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function scanTs(file: string, raw: string, ownClasses: ReadonlySet<string> = new Set()): Hit[] {
  const ts = typescript();
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, kind);
  const lineOf = (n: Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const hits: Hit[] = [];

  // What each name or member `= new X(…)` makes, and the comments on each line (a mark counts only in a comment, never
  // in a string). A name an argument reads is resolved where it is read (`resolve`).
  const made = new Map<string, string>();
  const comments = new Map<number, string>();
  let dgram = false;
  const noteComments = (at: number) => {
    for (const r of [...(ts.getLeadingCommentRanges(raw, at) ?? []), ...(ts.getTrailingCommentRanges(raw, at) ?? [])]) {
      const line = sf.getLineAndCharacterOfPosition(r.pos).line + 1;
      const text = raw.slice(r.pos, r.end);
      if (!(comments.get(line) ?? "").includes(text)) comments.set(line, `${comments.get(line) ?? ""} ${text}`);
    }
  };
  const nameOf = (n: Node): string | undefined =>
    ts.isIdentifier(n) || ts.isPrivateIdentifier(n) ? n.text : ts.isPropertyAccessExpression(n) ? n.name.text : undefined;
  const declare = (node: Node): void => {
    noteComments(node.pos);
    noteComments(node.end);
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /^(node:)?dgram$/.test(node.moduleSpecifier.text)) dgram = true;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && /^(node:)?dgram$/.test(node.arguments[0].text)) dgram = true;
    const newOf = (e: Expression | undefined) => (e && ts.isNewExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : undefined);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const name = nameOf(node.left);
      const cls = newOf(node.right);
      if (name && cls) made.set(name, cls);
    }
    if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.initializer) {
      const name = nameOf(node.name);
      const cls = newOf(node.initializer);
      if (name && cls) made.set(name, cls);
    }
    ts.forEachChild(node, declare);
  };
  declare(sf);
  const marked = (n: Node, mark: string) => new RegExp(`(//|/\\*)\\s*${mark}:\\s*\\S`).test(comments.get(lineOf(n)) ?? "");

  const resolve = (e: Expression | undefined, seen = new Set<Node>()): Value => {
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e))) e = e.expression;
    if (!e) return { kind: "unknown" };
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { kind: "fn" };
    if (ts.isNumericLiteral(e)) return { kind: "number" };
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return /^\d+$/.test(e.text) ? { kind: "number" } : { kind: "string", text: e.text };
    if (ts.isObjectLiteralExpression(e)) return { kind: "object", node: e };
    if (ts.isNewExpression(e) && ts.isIdentifier(e.expression)) return { kind: "new", name: e.expression.text };
    if (ts.isConditionalExpression(e)) {
      const [a, b] = [resolve(e.whenTrue, seen), resolve(e.whenFalse, seen)];
      return a.kind === "fn" && b.kind === "fn" ? a : { kind: "unknown" };
    }
    if (ts.isIdentifier(e)) {
      // The name's nearest declaration, scope by scope outward from where it is read: a parameter (a function by its
      // written type), a const (read in), a function; anything else, or two of the name in one scope, is not known.
      const name = e.text;
      /// Whether a binding (a name, or an object or array pattern of them at any depth, defaults too) binds `name`.
      const binds = (b: BindingName): boolean =>
        ts.isIdentifier(b) ? b.text === name : b.elements.some((el) => !ts.isOmittedExpression(el) && binds(el.name));
      for (let p: Node | undefined = e.parent; p; p = p.parent) {
        if (ts.isFunctionLike(p)) {
          const param = p.parameters.find((q) => binds(q.name));
          if (param) return ts.isIdentifier(param.name) && param.type && ts.isFunctionTypeNode(param.type) ? { kind: "fn" } : { kind: "unknown" };
        }
        // a loop's or a catch's own binding
        if ((ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isForStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer) && p.initializer.declarations.some((d) => binds(d.name))) return { kind: "unknown" };
        if (ts.isCatchClause(p) && p.variableDeclaration && binds(p.variableDeclaration.name)) return { kind: "unknown" };
        if (!(ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p))) continue;
        const found: Node[] = [];
        for (const st of p.statements) {
          if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) { if (binds(d.name)) found.push(d); }
          else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) found.push(st);
          else if (ts.isImportDeclaration(st) && st.importClause && st.importClause.getText(sf).match(new RegExp(`\\b${name}\\b`))) found.push(st);
        }
        if (found.length === 0) continue;
        if (found.length > 1) return { kind: "unknown" };
        const d = found[0]!;
        if (ts.isFunctionDeclaration(d)) return { kind: "fn" };
        if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0 && !seen.has(d)) return resolve(d.initializer, new Set([...seen, d]));
        return { kind: "unknown" };
      }
    }
    return { kind: "unknown" };
  };
  const text = (n: Node) => { const s = n.getText(sf).replace(/\s+/g, " "); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
  const unread = (n: Node) => `${text(n)} is not read here (not a literal, nor a const or function of this file)`;
  /// The value of an object literal's property, "" for a shorthand one, undefined without it; null where a spread
  /// (`...opts`) may hold it.
  const propOf = (obj: ObjectLiteralExpression, key: string): Expression | null | undefined => {
    for (const p of obj.properties) {
      if (ts.isSpreadAssignment(p)) return null;
      const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined);
      if (name !== key) continue;
      if (ts.isPropertyAssignment(p)) return p.initializer;
      if (ts.isShorthandPropertyAssignment(p)) return p.name;
      return null;
    }
    return undefined;
  };
  /// Why a host is not this machine's own, or null when it is the literal 127.0.0.1, ::1 or localhost.
  const hostWhy = (host: Expression | null | undefined): string | null => {
    if (host === undefined) return "no host: every interface";
    if (host === null) return "options spread: their host is not read here";
    const v = resolve(host);
    if (v.kind === "string" && LOCAL_NAMES.has(v.text)) return null;
    if (v.kind === "fn") return "no host: every interface";
    return `host ${text(host)} is not the literal 127.0.0.1, ::1 or localhost`;
  };
  /// Why options are not this machine's own: a socket path or descriptor (`keys`), else a loopback `host` key.
  const optionsWhy = (obj: ObjectLiteralExpression, local: string[], hostKey: string): string | null => {
    for (const k of local) { const p = propOf(obj, k); if (p === null) return "options spread: not read here"; if (p !== undefined) return null; }
    return hostWhy(propOf(obj, hostKey));
  };
  const at = (n: Node, why: string) => hits.push({ file, line: lineOf(n), why });

  const visit = (node: Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) judge(node);
    ts.forEachChild(node, visit);
  };
  const judge = (call: CallExpression | NewExpression) => {
    const callee = call.expression;
    const args = [...(call.arguments ?? [])];
    let name: string | undefined;
    let receiver: Expression | undefined;
    if (ts.isPropertyAccessExpression(callee)) { name = callee.name.text; receiver = callee.expression; }
    else if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) { name = callee.argumentExpression.text; receiver = callee.expression; }
    else if (ts.isIdentifier(callee)) name = callee.text;
    const spread = args.some((a) => ts.isSpreadElement(a));
    const label = `${text(callee)}(${args.map(text).join(", ")})`.slice(0, 90);

    if (ts.isNewExpression(call)) {
      const ws = name === "WebSocketServer" || (name === "Server" && receiver && /^(WebSocket|ws|WS)$/.test(receiver.getText(sf)));
      if (!ws) return;
      if (spread) return at(call, `${label}: a spread's options are not read here`);
      const opts = resolve(args[0]);
      if (opts.kind !== "object") return at(call, `${label}: options not read: say noServer, server or a local host`);
      if (opts.node.properties.some((p) => ts.isSpreadAssignment(p))) return at(call, `${label}: options spread: whether it shares a server or listens is not read here`);
      const noServer = propOf(opts.node, "noServer");
      const server = propOf(opts.node, "server");
      if ((noServer && noServer.kind === ts.SyntaxKind.TrueKeyword) || (server !== undefined && server !== null)) return;
      if (propOf(opts.node, "port") === undefined && propOf(opts.node, "host") === undefined) return;
      const why = hostWhy(propOf(opts.node, "host"));
      if (why) at(call, `${label}: ${why}`);
      return;
    }

    if (receiver && ts.isIdentifier(receiver) && (receiver.text === "Deno" || receiver.text === "Bun") && (name === "serve" || name === "listen")) {
      if (marked(call, "local-listen")) return;
      if (spread) return at(call, `${label}: a spread's options are not read here`);
      const opts = resolve(args[0]);
      if (opts.kind !== "object") return at(call, `${label}: no options: every interface`);
      const why = optionsWhy(opts.node, receiver.text === "Deno" ? ["path", "fd"] : ["unix", "fd"], "hostname");
      if (why) at(call, `${label}: ${why}`);
      return;
    }

    if (name === "listen" && receiver) {
      if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
        for (let p: Node | undefined = call.parent; p; p = p.parent) {
          if ((ts.isClassDeclaration(p) || ts.isClassExpression(p)) && p.members.some((m) => ts.isMethodDeclaration(m) && m.name.getText(sf) === "listen")) return;
        }
      }
      const owner = nameOf(receiver);
      const made_ = owner === undefined ? undefined : made.get(owner);
      if (made_ && ownClasses.has(made_)) return;
      if (marked(call, "local-listen")) return;
      if (spread) return at(call, `${label}: a spread's arguments are not read here`);
      if (args.length === 0) return at(call, `${label}: no host: every interface`);
      if (args.length > 1 && hostWhy(args[1]) === null) return; // a port, whatever it is, on a loopback host
      const first = resolve(args[0]);
      if (first.kind === "fn") return; // an event's listen(f), not a socket's
      if (first.kind === "object") { const why = optionsWhy(first.node, ["fd", "path", "handle"], "host"); if (why) at(call, `${label}: ${why}`); return; }
      if (first.kind === "string") return; // a Unix socket's path
      if (first.kind === "number") { const why = hostWhy(args[1]); if (why) at(call, `${label}: ${why}`); return; }
      return at(call, `${label}: ${unread(args[0]!)} (a local socket it is says local-listen: on its line)`);
    }

    if (name === "bind" && receiver && dgram) {
      if (marked(call, "local-discovery")) return;
      const tail = " (an outward LAN discovery says local-discovery: on its line)";
      if (spread) return at(call, `UDP ${label}: a spread's arguments are not read here${tail}`);
      if (args.length === 0) return at(call, `UDP ${label}: no address: every interface${tail}`);
      const first = resolve(args[0]);
      if (first.kind === "fn") return at(call, `UDP ${label}: no address: every interface${tail}`);
      if (first.kind === "object") { const why = optionsWhy(first.node, ["fd"], "address"); if (why) at(call, `UDP ${label}: ${why.replace("host", "address")}${tail}`); return; }
      if (first.kind === "number") { const why = hostWhy(args[1]); if (why) at(call, `UDP ${label}: ${why}${tail}`); return; }
      return at(call, `UDP ${label}: ${unread(args[0]!)}${tail}`);
    }
  };
  visit(sf);
  return hits;
}

/// The Rust text with each `#[cfg(test)] mod … { … }` blanked (lines kept).
export function withoutTestMods(text: string): string {
  let out = text;
  for (const m of text.matchAll(/#\[cfg\((?![^\]]*not\(test)[^\]]*\btest\b[^\]]*\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g)) {
    let depth = 0;
    let end = m.index! + m[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}" && --depth === 0) break;
    }
    out = out.slice(0, m.index!) + text.slice(m.index!, end + 1).replace(/[^\n]/g, " ") + out.slice(end + 1);
  }
  return out;
}

const RUST_LOCAL = /^\(?\s*("(127\.0\.0\.1|\[::1\]|::1|localhost)[":]|(std::net::)?(Ipv4Addr|Ipv6Addr)::LOCALHOST\b|(std::net::)?IpAddr::(V4|V6)\((std::net::)?(Ipv4Addr|Ipv6Addr)::LOCALHOST\))/;

export function scanRust(file: string, raw: string): Hit[] {
  const text = withoutTestMods(stripComments(raw));
  const hits: Hit[] = [];
  for (const m of text.matchAll(/\b(TcpListener|UdpSocket)\s*::\s*bind\s*\(/g)) {
    const call = callArgs(text, m.index! + m[0].length - 1);
    if (!call) continue;
    const [addr] = call.args;
    if (addr !== undefined && RUST_LOCAL.test(addr)) continue;
    hits.push({ file, line: lineAt(text, m.index!), why: `${m[1]}::bind(${short(call.args)}): not a loopback literal` });
  }
  return hits;
}

export function scanOther(file: string, raw: string): Hit[] {
  const text = stripComments(raw);
  const hits: Hit[] = [];
  text.split("\n").forEach((l, i) => {
    if (/(^|[^\w.$])bind\s*\(/.test(l) && !/sockaddr_un/.test(l)) hits.push({ file, line: i + 1, why: "bind( without sockaddr_un on its line" });
  });
  return hits;
}

export function scanFile(file: string, raw: string, ownClasses: ReadonlySet<string> = new Set()): Hit[] {
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(file)) return /listen|bind|serve|Server/.test(raw) ? scanTs(file, raw, ownClasses) : [];
  if (file.endsWith(".rs")) return scanRust(file, raw);
  if (/\.(swift|c|h|m|mm|cc|cpp)$/.test(file)) return scanOther(file, raw);
  return [];
}

/// Tunnels into a station, as words (a file's whitespace made one space first, so a name split across lines is one).
export const TUNNEL = /\b(tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale (funnel|serve)|bore\.pub|bore (local|server)|ekzhang\/bore|serveo|frp[cs]?|fatedier|localhost\.run|pinggy|zrok|tunnelmole|loophole\.cloud|telebit|playit\.gg)\b/i;

const TUNNEL_WORD = /tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale|bore|serveo|frp|fatedier|localhost\.run|pinggy|zrok|tunnelmole|loophole|telebit|playit/i;

export function scanTunnels(file: string, raw: string): Hit[] {
  // One space for each run of whitespace, and of a comment's leaders where a line breaks (`//`, `#`, `*`), each kept
  // character's place in the file beside it.
  if (!TUNNEL_WORD.test(raw)) return [];
  let flat = "";
  const at: number[] = [];
  for (const m of raw.matchAll(/\s*\n\s*(?:(?:\/\/+|#+|\*+)(?=\s))?\s*|\s+|[^\s]/g)) {
    flat += /^\s|^$/.test(m[0]) || m[0].includes("\n") ? " " : m[0];
    at.push(m.index!);
  }
  const hits: Hit[] = [];
  for (const m of flat.matchAll(new RegExp(TUNNEL.source, "gi"))) hits.push({ file, line: lineAt(raw, at[m.index!]!), why: `names a tunnel: ${m[0]}` });
  return hits;
}

const isTest = (f: string) => /(^|\/)tests?\//.test(f) || /\.test\./.test(f);

/// The files read: every one these roots track but the tests' (each read for tunnels; code also for its listeners).
export const scannedFiles = (tracked: readonly string[]) =>
  tracked.filter((f) => f !== "" && ROOTS.some((r) => f.startsWith(`${r}/`)) && !isTest(f));

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...ROOTS], { cwd: root, encoding: "utf8" }).split("\0");
  const files = scannedFiles(tracked);
  const hits: Hit[] = [];
  const texts = files.map((f) => [f, readFileSync(join(root, f))] as const).filter(([, b]) => !b.includes(0)).map(([f, b]) => [f, b.toString("utf8")] as const);
  // (TypeScript's parser only for the files that could hold such a call)
  const ownClasses = new Set(texts.filter(([f, raw]) => /\.(ts|tsx|js|mjs|cjs)$/.test(f) && raw.includes("listen")).flatMap(([, raw]) => listenClasses(raw)));
  for (const [f, raw] of texts) hits.push(...scanFile(f, raw, ownClasses), ...scanTunnels(f, raw));
  for (const h of hits) console.log(`${h.file}:${h.line}: ${h.why}`);
  if (hits.length > 0) {
    console.log("A station listens on this machine only (the root AGENTS.md, No way into a station from outside): bind 127.0.0.1, a Unix socket or the launcher's fd, and name no tunnel.");
    process.exit(1);
  }
}
