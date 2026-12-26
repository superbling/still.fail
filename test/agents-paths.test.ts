// scripts/agents-paths.ts claudeIssues: every AGENTS.md has a CLAUDE.md beside it that says only @AGENTS.md, and
// every CLAUDE.md an AGENTS.md beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS_MOST, claudeIssues, pathIssues, sizeIssue, WITH_THEIR_PART } from "../scripts/agents-paths.ts";
import { GONE } from "../scripts/station-support-apart.ts";

const of = (files: Record<string, string>) => claudeIssues(Object.keys(files), (f) => files[f]!);

test("a pair whose CLAUDE.md is @AGENTS.md and at most one line end passes", () => {
  assert.deepEqual(of({ "AGENTS.md": "# rules", "CLAUDE.md": "@AGENTS.md\n", "a/AGENTS.md": "x", "a/CLAUDE.md": "@AGENTS.md", "b/AGENTS.md": "x", "b/CLAUDE.md": "@AGENTS.md\r\n" }), []);
});

test("a CLAUDE.md with anything more is refused: a blank line, spaces, a second line end", () => {
  for (const more of ["@AGENTS.md\n\n", "  @AGENTS.md\n", "@AGENTS.md  \n", "\n@AGENTS.md\n", "@AGENTS.md\r\n\r\n", "@AGENTS.md\n\r\n"]) {
    assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": more }).length, 1, JSON.stringify(more));
  }
});

test("a CLAUDE.md with rules of its own is refused", () => {
  const issues = of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "@AGENTS.md\n- also never do this\n" });
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /^a\/CLAUDE\.md: says more than @AGENTS\.md/);
  assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "@../AGENTS.md" }).length, 1);
  assert.equal(of({ "a/AGENTS.md": "x", "a/CLAUDE.md": "" }).length, 1);
});

test("an AGENTS.md alone, or a CLAUDE.md alone, is refused", () => {
  assert.deepEqual(of({ "a/AGENTS.md": "x" }), ["a/AGENTS.md: no a/CLAUDE.md beside it saying @AGENTS.md"]);
  assert.deepEqual(of({ "CLAUDE.md": "@AGENTS.md" }), ["CLAUDE.md: no AGENTS.md beside it"]);
});

test("a file only named like one is not one", () => {
  assert.deepEqual(of({ "docs/NOT-AGENTS.md": "x", "docs/MYCLAUDE.md": "y" }), []);
});

test("OVER files may shrink freely without failing CI, while exceeding the ceiling still fails", () => {
  const over = { "legacy/AGENTS.md": 20_000 };
  assert.equal(sizeIssue("legacy/AGENTS.md", 20_000, over), null);
  assert.equal(sizeIssue("legacy/AGENTS.md", 18_000, over), null);
  assert.equal(sizeIssue("legacy/AGENTS.md", 10_000, over), null);
  assert.match(sizeIssue("legacy/AGENTS.md", 20_001, over) ?? "", /over its 20000/);
  assert.equal(sizeIssue("normal/AGENTS.md", AGENTS_MOST, over), null);
  assert.match(sizeIssue("normal/AGENTS.md", AGENTS_MOST + 1, over) ?? "", /over its 16384/);
});

test("a path that is not there is refused, but the Node station's where a native part is made of its rules", () => {
  const there = new Set(["scripts", "scripts/a.ts", "station", "station/native", "station/native/x.rs"]);
  const gone = `${GONE}/main.ts`;
  const text = `Run \`scripts/a.ts\`.\nThe \`origin/main\` of \`x.rs\`, \`scripts/b.ts\` and \`${gone}\`.\n`;
  assert.deepEqual(pathIssues("station/native/AGENTS.md", text, there),
    ["station/native/AGENTS.md:2: `scripts/b.ts` is not in the repository", `station/native/AGENTS.md:2: \`${gone}\` is not in the repository`]);
  for (const file of WITH_THEIR_PART) {
    assert.deepEqual(pathIssues(file, text, there), [`${file}:2: \`scripts/b.ts\` is not in the repository`]);
    assert.deepEqual(pathIssues(file, "Run `scripts/a.ts`.\n", there), [`${file}: names nothing of the Node station any more: take it out of WITH_THEIR_PART in scripts/agents-paths.ts`]);
  }
});
