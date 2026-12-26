// No polling between still.fail's own parts (the root AGENTS.md): a line a change adds to the cloud
// that sets a timer going says on it which timer it is with "timer:" (a heartbeat, a sample of this machine, a retry
// after a failure, a timeout or deadline, a debounce, an outside system that tells nothing). A timer is any way to be
// woken later or again: an interval, a repeat or a schedule of Effect's, a sleep or a tick of it, a Durable Object's
// alarm, a setTimeout (one that sets itself again is a poll by another name). `.every(` with a time (a constant's name,
// a number, `this.timing`): a list's is not one. Each file a change touched is read whole by TypeScript's parser, and
// each timer any of whose lines the change added is told (`timer:` on one of its lines): a call in a string or a
// comment is none, `setTimeout (f)` is one, and so is one written over lines (`await Effect` / `.sleep(12)`).
//   git diff -U0 <range> -- <paths> | node scripts/timers.ts [--at <rev>]   (prints each untold one, and fails then)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Expression, Node } from "typescript";

type Ts = typeof import("typescript");
let tsLoaded: Ts | undefined;
const typescript = (): Ts => (tsLoaded ??= createRequire(import.meta.url)("typescript") as Ts);

/// A line that could set one (the parser reads only those).
const MAYBE = /setInterval|setTimeout|setAlarm|every|Schedule|Effect|Stream/;
const EFFECT = new Set(["repeat", "forever", "sleep", "schedule"]);
const STREAM = /^(tick|repeat|schedule|fromSchedule|repeatEffect\w*)$/;
const SCHEDULE = new Set(["spaced", "fixed", "exponential", "windowed", "duration", "cron", "recurs", "forever"]);

/// The timers set going in a source: each one's first and last line (from 1).
export function timersIn(code: string): { from: number; to: number }[] {
  if (!MAYBE.test(code)) return [];
  const ts = typescript();
  const sf = ts.createSourceFile("x.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const named = (e: Expression, name: string) => ts.isIdentifier(e) && e.text === name;
  const out: { from: number; to: number }[] = [];
  const at = (n: Node) => out.push({ from: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, to: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1 });
  const visit = (n: Node): void => {
    let timer = false;
    if (ts.isPropertyAccessExpression(n) && named(n.expression, "Schedule") && SCHEDULE.has(n.name.text)) timer = true;
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isIdentifier(e) && (e.text === "setInterval" || e.text === "setTimeout")) timer = true;
      if (ts.isPropertyAccessExpression(e)) {
        const name = e.name.text;
        if (name === "setInterval" || name === "setTimeout" || name === "setAlarm") timer = true;
        if (named(e.expression, "Effect") && EFFECT.has(name)) timer = true;
        if (named(e.expression, "Stream") && STREAM.test(name)) timer = true;
        const first = n.arguments[0];
        if (name === "every" && first && (/^[A-Z0-9]/.test(first.getText(sf)) || /^this\.timing\b/.test(first.getText(sf)))) timer = true;
      }
    }
    if (timer) at(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/// The timers a change touched (`added`: its lines, from 1) that say on none of their lines which they are, each as
/// `<first line>:<its text>`.
export function untoldIn(code: string, added: ReadonlySet<number>): string[] {
  const lines = code.split("\n");
  const out = new Set<string>();
  for (const { from, to } of timersIn(code)) {
    const span = Array.from({ length: to - from + 1 }, (_, k) => from + k);
    if (!span.some((l) => added.has(l)) || span.some((l) => (lines[l - 1] ?? "").includes("timer:"))) continue;
    out.add(`${from}:${lines[from - 1] ?? ""}`);
  }
  return [...out];
}

/// The lines (numbered from 1) that set a timer going without saying which it is, each line read alone.
export function untold(lines: readonly string[]): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (untoldIn(line, new Set([1])).length > 0) out.push(`${i + 1}:${line}`);
  });
  return out;
}

/// The lines a unified diff (`git diff -U0`) adds, by the file it adds them to (none for a file it deletes).
export function addedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? undefined : line.slice(4).replace(/^b\//, "");
      continue;
    }
    const m = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const set = out.get(file) ?? new Set<number>();
      for (let k = 0; k < count; k++) set.add(start + k);
      if (count > 0) out.set(file, set);
    }
  }
  return out;
}

/// The git-show object spec for `file` at `rev` (`:` reads the index as `:<file>`, not `::<file>`).
export function gitShowSpec(rev: string, file: string): string {
  return rev === ":" ? `:${file}` : `${rev}:${file}`;
}

if (import.meta.main) {
  // A diff on stdin; each file read whole as the change left it (`--at <rev>`, `:` for the index; the work tree without).
  const at = process.argv.indexOf("--at");
  const rev = at >= 0 ? process.argv[at + 1] : undefined;
  const found: string[] = [];
  for (const [file, added] of addedLines(readFileSync(0, "utf8"))) {
    const code = rev === undefined ? readFileSync(file, "utf8") : execFileSync("git", ["show", gitShowSpec(rev, file)], { encoding: "utf8", maxBuffer: 1 << 28 });
    for (const l of untoldIn(code, added)) found.push(`${file}:${l}`);
  }
  for (const l of found) console.log(l);
  process.exit(found.length > 0 ? 1 : 0);
}
