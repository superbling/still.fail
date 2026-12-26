import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PAGES, effective, privacyIssues } from "../scripts/privacy-page.ts";

const page = (lang: "zh" | "en", day: number, ...body: string[]) => `<html lang="${lang}"><body><p class="meta">${lang === "zh" ? `生效日期：2026 年 12 月 ${day} 日` : `Effective: December ${day}, 2026`}</p>${body.map((b) => `<p>${b}</p>`).join("\n")}</body></html>`;
const pages = (day: number, zh: string[], en: string[]) => ({ zh: page("zh", day, ...zh), en: page("en", day, ...en) });
const base = pages(1, ["开头。", "删除聊天时，下次备份才删。日志保留 30 天。", "结尾。"], ["Start.", "A deleted chat goes at the next backup. Logs stay 30 days.", "End."]);
const with2 = (day: number, zh: string, en: string) => pages(day, ["开头。", zh, "结尾。"], ["Start.", en, "End."]);

test("the pages as they are say the same versions and day, and pass against themselves", () => {
  const now = { zh: readFileSync(new URL("../" + PAGES.zh, import.meta.url), "utf8"), en: readFileSync(new URL("../" + PAGES.en, import.meta.url), "utf8") };
  assert.match(effective(now.zh)!, /^20\d\d-\d\d-\d\d$/);
  assert.deepEqual(privacyIssues(now, now, 0), []);
});

test("a sentence reworded for the newest version alone is refused in each language, one that says from which version passes", () => {
  const issues = privacyIssues(base, with2(2, "删除聊天时，马上通知。日志保留 30 天。", "A deleted chat goes at once. Logs stay 30 days."), 100);
  assert.equal(issues.length, 2, issues.join("\n"));
  assert.match(issues[0]!, /下次备份才删/);
  assert.match(issues[1]!, /at the next backup/);
  const both = with2(2, "0.1.200 起，删除聊天时，马上通知；更早的版本下次备份才删。日志保留 30 天。", "From 0.1.200, a deleted chat goes at once; earlier versions wait for the next backup. Logs stay 30 days.");
  assert.deepEqual(privacyIssues(base, both, 100), []);
  // What a version said is no way round it: the same paragraph reworded again needs a version of its own.
  assert.equal(privacyIssues(both, with2(3, "0.1.200 起，删除聊天时不通知。日志保留 30 天。", "From 0.1.200, a deleted chat tells no one. Logs stay 30 days."), 100).length, 4);
});

test("a stable release past a version frees no sentence that still holds, only one about the versions before", () => {
  const was = with2(1, "0.1.200 之前的版本会上传。0.1.200 起，不再上传。", "Versions before 0.1.200 upload. From 0.1.200, nothing is uploaded.");
  for (const [zh, en] of [["不再上传图片。", "No picture is uploaded."], ["", ""]] as const) assert.equal(privacyIssues(was, with2(2, "0.1.200 之前的版本会上传。" + zh, "Versions before 0.1.200 upload. " + en), 300).length, 2);
  assert.deepEqual(privacyIssues(was, with2(2, "0.1.200 起，不再上传。", "From 0.1.200, nothing is uploaded."), 200), []);
});

test("a version said elsewhere in the same paragraph excuses no other sentence of it", () => {
  const zh = "删除聊天时，马上通知。日志保留 30 天。0.1.200 起，记录安装。", en = "A deleted chat goes at once. Logs stay 30 days. From 0.1.200, installs are kept.";
  assert.equal(privacyIssues(base, with2(2, zh, en), 100).length, 2);
});

test("a new paragraph or sentence passes; a sentence taken out, or a change with the trailer, is held to its reason", () => {
  assert.deepEqual(privacyIssues(base, with2(2, "删除聊天时，下次备份才删。日志保留 30 天。云端记录安装。", "A deleted chat goes at the next backup. Logs stay 30 days. The cloud keeps installs."), 100), []);
  const out = with2(2, "删除聊天时，下次备份才删。", "A deleted chat goes at the next backup.");
  assert.equal(privacyIssues(base, out, 100).length, 2);
  assert.deepEqual(privacyIssues(base, out, 100, "the cloud keeps no logs any more"), []);
});

test("what only versions before the newest stable release did may go", () => {
  const old = with2(1, "0.1.50 之前的版本会上传。", "Versions before 0.1.50 upload.");
  const now = pages(2, ["开头。", "结尾。"], ["Start.", "End."]);
  assert.deepEqual(privacyIssues(old, now, 50), []);
  assert.equal(privacyIssues(old, now, 49).length, 2);
});

test("the two languages part, or the day goes back: refused, the trailer or not", () => {
  assert.match(privacyIssues(base, with2(2, "0.1.200 起通知，更早的不通知。", "A deleted chat goes from 0.1.201; not before."), 100)[0]!, /zh: 0\.1\.200; in en: 0\.1\.201/);
  assert.match(privacyIssues(base, { zh: base.zh, en: page("en", 2, "Start.") }, 100, "why")[0]!, /effective dates differ/);
  assert.match(privacyIssues(pages(5, ["一。"], ["One."]), pages(4, ["一。"], ["One."]), 100, "why")[0]!, /went back/);
  assert.match(privacyIssues(base, { zh: page("zh", 1, "开头。", "新的。", "删除聊天时，下次备份才删。日志保留 30 天。", "结尾。"), en: base.en }, 100)[0]!, /only web\/public\/privacy\.html changed/);
});
