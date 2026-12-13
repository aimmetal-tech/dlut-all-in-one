import assert from "node:assert/strict";
import { test } from "node:test";
import { cases, covers, grade, groups } from "../scripts/answer-cases.mjs";

const sample = (id: string) => cases.find(s => s.id === id)!;
const citation = (key: string, files: string[] = []) => ({ key, files });

test("准确率题库的题号、问题、上下文依赖与正负标注一致", () => {
  assert.equal(cases.length, 60);
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  assert.equal(new Set(cases.map(c => c.question)).size, cases.length);
  for (const row of cases) {
    assert.ok(row.id[0] in groups);
    assert.equal(row.id.startsWith("N"), !!row.absent);
    assert.equal(row.id.startsWith("T"), !!row.parent);
    if (row.parent) assert.ok(sample(row.parent) && !sample(row.parent).parent);
    assert.equal(row.sources.length > 0, !row.absent);
    assert.equal(row.facts.length > 0, !row.absent);
  }
});

test("同义时间、日期格式和等价来源可接受，错误时刻、少引一篇或无引用不能得分", () => {
  const q = sample("D06");
  const refs = [citation("courses/8943")];
  assert.ok(grade(q, "2026-09-14 下午5点 [1]", refs, "answered").pass);
  assert.ok(grade(q, "9月14日17：00", [citation("campus/8953")], "budget").pass);
  assert.ok(!grade(q, "9月14日17:30", refs, "answered").pass);
  assert.ok(!grade(q, "9月14日17:00", [], "answered").pass);
  assert.ok(!grade(q, "9月14日17:00", [citation("courses/8763")], "answered").pass);
  assert.ok(covers(sample("M03"), ["campus/8953", "courses/7733"]));
  assert.ok(!covers(sample("M03"), ["campus/8953", "courses/8943"]));
});

test("附件同时核对回答和实际入口，拒答题须明确没有证据，接口错误不能得分", () => {
  const q = sample("F02");
  assert.ok(!grade(q, "12周.xlsx", [citation("campus/9693")], "answered").pass);
  assert.ok(grade(q, "12周.xlsx", [citation("campus/9693", ["12周.xlsx"])], "answered").pass);
  const negative = sample("N01");
  assert.ok(grade(negative, "暂未找到相关通知", [], "no-evidence").pass);
  assert.ok(!grade(negative, "暂未找到相关通知", [], "error").pass);
  assert.ok(!grade(negative, "暂未找到", [citation("campus/9773")], "answered").pass);
});
