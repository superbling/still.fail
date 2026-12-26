// The paths the agents' rules name (every AGENTS.md: the root AGENTS.md, These files are kept true) are there: a word in
// backticks that reads as a path (a slash in it; no space, pattern, placeholder or `…`; its first part a directory
// there, or its last a file's name) names a file or directory the repository tracks, from the AGENTS.md's own
// directory or from the root. (`origin/main`, `thread/start` read as none.) A change that moves or removes one corrects
// the rule in the same change. Prints each one that is not, and fails then.
// Each AGENTS.md also stays within AGENTS_MOST bytes: the session hooks hand an agent every rules file its tools touch,
// a piece at a time beside its tool results, so a file grown into an inventory of sources, a changelog or a wave's
// progress buries the rules and fills the agent's context (pion/client-core's reached 267 KB). What a source does is
// said in its own comments; an AGENTS.md says only the rules. OVER holds the files from before at the most they may
// have, which may only fall.
// Beside every AGENTS.md is a CLAUDE.md that says only `@AGENTS.md` (Claude Code reads CLAUDE.md and follows the
// import), and beside every CLAUDE.md an AGENTS.md: a CLAUDE.md with rules of its own is a second rules file the other
// runtimes never read.
//   node scripts/agents-paths.ts
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { GONE } from "./station-support-apart.ts";

/// Each AGENTS.md without its CLAUDE.md, each CLAUDE.md without its AGENTS.md, and each CLAUDE.md that says more than
/// `@AGENTS.md` (and at most one line end after it).
export function claudeIssues(tracked: readonly string[], read: (file: string) => string): string[] {
  const out: string[] = [];
  const has = new Set(tracked);
  const beside = (file: string, name: string) => (dirname(file) === "." ? name : `${dirname(file)}/${name}`);
  for (const file of tracked) {
    if (file === "AGENTS.md" || file.endsWith("/AGENTS.md")) {
      if (!has.has(beside(file, "CLAUDE.md"))) out.push(`${file}: no ${beside(file, "CLAUDE.md")} beside it saying @AGENTS.md`);
    } else if (file === "CLAUDE.md" || file.endsWith("/CLAUDE.md")) {
      if (!has.has(beside(file, "AGENTS.md"))) out.push(`${file}: no ${beside(file, "AGENTS.md")} beside it`);
      else if (!/^@AGENTS\.md(\r?\n)?$/.test(read(file))) out.push(`${file}: says more than @AGENTS.md: put its rules in ${beside(file, "AGENTS.md")}`);
    }
  }
  return out;
}

export const AGENTS_MOST = 16_384;

/// Returns an error message only when `bytes` exceeds the file's ceiling (`OVER[file]` or `AGENTS_MOST`).
/// Shrinking an `OVER` file is always allowed without editing `OVER`.
export function sizeIssue(file: string, bytes: number, over: Record<string, number>, limit = AGENTS_MOST): string | null {
  const most = Object.hasOwn(over, file) ? over[file]! : limit;
  if (bytes > most) {
    return `${file}: ${bytes} bytes, over its ${most}: keep only the rules (what a source does is said in its own comments)`;
  }
  return null;
}

/// Rules that a native part is made of too (scripts/native.ts), so that a word changed in one builds that part again
/// everywhere: what they name of the Node station, gone (the root AGENTS.md), is put right with the part's next change.
export const WITH_THEIR_PART = ["station/native/helper/AGENTS.md", "station/native/rescue/AGENTS.md"];

const PATH = /^[\w.@+-]+(\/[\w.@+-]+)*\/?$/;
/// Each line of `file` (an AGENTS.md saying `text`) that names a path not among those `there`.
export function pathIssues(file: string, text: string, there: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const dir = dirname(file);
  let old = false;
  text.split("\n").forEach((line, i) => {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const word = match[1] ?? "";
      if (!word.includes("/") || !PATH.test(word) || word.startsWith("@")) continue;
      const path = word.replace(/\/$/, "");
      const from = [normalize(join(dir, path)), normalize(path)];
      const first = path.split("/")[0] ?? "";
      const named = /\.\w+$/.test(path);
      if (!named && !there.has(normalize(join(dir, first))) && !there.has(first)) continue;
      if (from.some((p) => there.has(p))) continue;
      if (WITH_THEIR_PART.includes(file) && `${path}/`.startsWith(`${GONE}/`)) old = true;
      else out.push(`${file}:${i + 1}: \`${word}\` is not in the repository`);
    }
  });
  if (WITH_THEIR_PART.includes(file) && !old) out.push(`${file}: names nothing of the Node station any more: take it out of WITH_THEIR_PART in scripts/agents-paths.ts`);
  return out;
}

if (import.meta.main) main();

function main() {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "");
  const there = new Set<string>();
  for (const file of tracked) {
    there.add(file);
    for (let d = dirname(file); d !== "."; d = dirname(d)) there.add(d);
  }

  const OVER: Record<string, number> = {
    "pion/station/AGENTS.md": 25_400,
  };

  const missing: string[] = [];
  for (const file of tracked.filter((f) => f === "AGENTS.md" || f.endsWith("/AGENTS.md"))) {
    const text = readFileSync(join(root, file), "utf8");
    const bytes = Buffer.byteLength(text);
    const tooBig = sizeIssue(file, bytes, OVER);
    if (tooBig) missing.push(tooBig);
    missing.push(...pathIssues(file, text, there));
  }
  for (const file of Object.keys(OVER)) {
    if (!tracked.includes(file)) missing.push(`${file}: not in the repository: take it out of OVER in scripts/agents-paths.ts`);
  }
  missing.push(...claudeIssues(tracked, (f) => readFileSync(join(root, f), "utf8")));
  if (missing.length > 0) {
    console.log(missing.join("\n"));
    console.log("(an AGENTS.md names a path that is not there, has grown past its size, or its CLAUDE.md says more than @AGENTS.md: say where it went, or take it out)");
    process.exit(1);
  }
}
