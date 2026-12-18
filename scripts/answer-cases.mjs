import { readFileSync } from "node:fs";

const fixtures = JSON.parse(readFileSync(new URL("../backend/datasets/samples.json", import.meta.url), "utf8"));
const pattern = entry => new RegExp(entry.pattern, entry.flags);

export const groups = fixtures.groups;
export const cases = fixtures.answers.map(sample => ({
  ...sample, facts: sample.facts.map(pattern), forbid: sample.forbid ? pattern(sample.forbid) : undefined,
}));

// 对齐全半角、常见日期时间格式和正文引用。去掉编号，避免把 [3] 误作答案中的数量。
function normalize(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\[\d+\]|\s|\*/g, "")
    .replace(/[—–－]/g, "-").replace(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, "$1年$2月$3日")
    .replace(/(\d{1,2})[点时](半|\d{1,2}分?)?/g, (_, hour, minutes) =>
      hour + ":" + (minutes === "半" ? "30" : (minutes || "00").replace("分", "").padStart(2, "0")))
    .replace(/(下午|晚上|傍晚)0?([1-9]):/g, (_, period, hour) => period + (Number(hour) + 12) + ":");
}

export function covers(sample, keys) {
  return sample.sources.every(group => group.some(k => keys.includes(k)));
}

export function grade(sample, text, references, end) {
  const answer = normalize(text);
  const ids = references.map(r => r.key);
  if (sample.absent) {
    const pass = end === "no-evidence" && !ids.length && /未找到|未查到/.test(answer);
    return { pass, reason: pass ? "pass" : "abstain" };
  }
  const missing = sample.facts.flatMap((re, i) => re.test(answer) ? [] : [i + 1]);
  const facts = !missing.length && !sample.forbid?.test(answer);
  const cited = covers(sample, ids);
  const files = sample.file === undefined || references.some(ref => sample.sources.flat().includes(ref.key) &&
    (sample.file === null ? !ref.files.length : ref.files.includes(sample.file)));
  const pass = facts && cited && files && ["answered", "budget"].includes(end);
  return { pass, facts, cited, files, missing, reason: pass ? "pass" : !cited ? "citation" : !files ? "file" : "fact" };
}
