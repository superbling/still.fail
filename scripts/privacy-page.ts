// The privacy policy (web/public/privacy.html and its en/ twin) stays true for every version still released: it goes
// out with the cloud (cloud/src/privacy.ts), to the people of the last stable release as to the test channel's. So what
// it already says is not reworded for the newest version alone.
//
//   node scripts/privacy-page.ts BASE..HEAD
//
// Refused: the two languages parting (a version or the effective date only one of them says, a change to only one), an
// effective date going back, and a sentence taken out or reworded where the words in its place name no version it
// changed from ("From 0.1.18780, …. Earlier versions …"). A sentence about versions before one that the newest stable
// release is past may go. So may one with a commit trailer saying why no released version makes the page untrue, for a
// change of wording alone, or one of the cloud's that holds for every version at once:
//   Privacy-wording: <why>
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PAGES = { zh: "web/public/privacy.html", en: "web/public/en/privacy.html" };
export type Pages = { zh: string; en: string };

const VERSION = /0\.1\.(\d+)/g;
const versions = (text: string) => [...text.matchAll(VERSION)].map((m) => Number(m[1]));
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The day a page says it takes effect, as YYYY-MM-DD, or null. */
export function effective(html: string): string | null {
  const zh = /生效日期：(\d{4}) 年 (\d+) 月 (\d+) 日/.exec(html), en = /Effective: ([A-Z][a-z]+) (\d+), (\d{4})/.exec(html);
  const [y, m, d] = zh ? [zh[1]!, Number(zh[2]), zh[3]!] : en ? [en[3]!, MONTHS.indexOf(en[1]!) + 1, en[2]!] : ["", 0, ""];
  return m ? `${y}-${String(m).padStart(2, "0")}-${d.padStart(2, "0")}` : null;
}

/** The words of a page's body, a paragraph, list item, heading or table cell each, but for its date's. */
const blocks = (html: string) => (html.split(/<body[^>]*>/)[1] ?? html).replace(/<p class="meta">[\s\S]*?<\/p>/, "").replace(/<!--[\s\S]*?-->/g, "")
  .split(/<\/?(?:p|li|ul|ol|h\d|td|th|tr|table|div|template)\b[^>]*>/).map((b) => b.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
const sentences = (block: string) => block.split(/(?<=[。；;])|(?<=[.?!])\s/).map((s) => s.trim()).filter(Boolean);

/** Says only what versions before one do ("Versions before 0.1.N …"), and nothing of N or later: the newest such N, or null. */
const onlyBefore = (s: string) => (/起|之后|\bfrom\b|\blater\b|\bsince\b/i.test(s) || !/0\.1\.\d+\s*之前|\bbefore 0\.1\.\d+/i.test(s) ? null : Math.max(...versions(s)));

/** Each run that changed in a list of blocks or sentences: those of `old` it took out, and those in their place. */
function changes(old: string[], now: string[]): [string[], string[]][] {
  const same = Array.from({ length: old.length + 1 }, () => new Array<number>(now.length + 1).fill(0));
  for (let i = old.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--) same[i]![j] = old[i] === now[j] ? same[i + 1]![j + 1]! + 1 : Math.max(same[i + 1]![j]!, same[i]![j + 1]!);
  const runs: [string[], string[]][] = [];
  let run: [string[], string[]] = [[], []], i = 0, j = 0;
  while (i < old.length || j < now.length) {
    if (i < old.length && j < now.length && old[i] === now[j]) { runs.push(run); run = [[], []]; i++; j++; }
    else if (j >= now.length || (i < old.length && same[i + 1]![j]! >= same[i]![j + 1]!)) run[0].push(old[i++]!);
    else run[1].push(now[j++]!);
  }
  return [...runs, run].filter(([a, b]) => a.length || b.length);
}

/** What is wrong with `now` after `base`. `stable`: the newest stable release (0.1.N). `reason`: a Privacy-wording trailer's. */
export function privacyIssues(base: Pages, now: Pages, stable: number, reason = ""): string[] {
  const issues: string[] = [];
  const said = (html: string) => versions(blocks(html).join("\n")).sort((a, b) => a - b);
  const zh = said(now.zh), en = said(now.en);
  if (zh.join() !== en.join()) {
    const only = (a: number[], b: number[]) => [...new Set(a)].filter((v) => a.filter((x) => x === v).length > b.filter((x) => x === v).length).map((v) => `0.1.${v}`).join(", ") || "none";
    issues.push(`the two languages name different versions (more often in zh: ${only(zh, en)}; in en: ${only(en, zh)})`);
  }
  const day = effective(now.zh), was = effective(base.zh);
  if (!day || day !== effective(now.en)) issues.push(`the effective dates differ: zh ${day}, en ${effective(now.en)}`);
  else if (was && day < was) issues.push(`the effective date went back, from ${was} to ${day}`);
  const runs = { zh: changes(blocks(base.zh), blocks(now.zh)), en: changes(blocks(base.en), blocks(now.en)) };
  if (!reason && !runs.zh.length !== !runs.en.length) issues.push(`only ${runs.zh.length ? PAGES.zh : PAGES.en} changed: say it in both languages`);
  if (reason) return issues;
  // (sentence by sentence within what changed: a version said elsewhere in a long paragraph is no excuse for this one)
  for (const lang of ["zh", "en"] as const) for (const [was, is] of runs[lang]) for (const [out, put] of changes(was.flatMap(sentences), is.flatMap(sentences))) {
    // (the words in its place: versions they did not have before)
    const before = new Set(out.flatMap(versions));
    if (put.flatMap(versions).some((v) => !before.has(v))) continue;
    for (const s of out) {
      const until = onlyBefore(s);
      if (until !== null && until <= stable) continue;
      issues.push(`${PAGES[lang]}: "${s}" is gone or reworded, and nothing in its place says from which version`);
    }
  }
  return issues;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const range = process.argv[2]!, [from, to] = range.split(/\.{2,3}/) as [string, string];
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 });
  const at = (rev: string): Pages => ({ zh: git("show", `${rev}:${PAGES.zh}`), en: git("show", `${rev}:${PAGES.en}`) });
  const now = to ? at(to) : { zh: readFileSync(PAGES.zh, "utf8"), en: readFileSync(PAGES.en, "utf8") };
  const stable = Math.max(...readdirSync("docs/releases").map((f) => Number(/^0\.1\.(\d+)\.md$/.exec(f)?.[1] ?? 0)));
  const reason = /^Privacy-wording:\s*(\S.*)$/m.exec(git("log", "--format=%B", range))?.[1];
  const issues = privacyIssues(at(from), now, stable, reason);
  if (issues.length) {
    console.error(issues.join("\n") + `\nThe page is every released version's (scripts/privacy-page.ts). Say what holds from which version and what earlier ones do ("From 0.1.N, …. Earlier versions …"; a change not merged yet: N = \`git rev-list --count origin/main\`), or, where every released version still does as the page says, add the commit trailer "Privacy-wording: <why>".`);
    process.exit(1);
  }
}
