// 以 2026 年秋季学期为参照，固定查询和相关通知编号，不调用模型。
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { academicCalendar, noticeScope } from "../src/lib/agent/calendar.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { dataDir } from "../src/lib/site/paths.ts";

const selection = ["campus/8953", "courses/8943", "campus/8933"];
const weekly = ["campus/9923", "campus/9843", "campus/9803"];
const exact = [
  ["第16周校内本科考试安排", ["campus/9923"]],
  ["16周.xlsx", ["campus/9923"]],
  ["本科考试", weekly],
  ["本科生考试", weekly],
  ["考试周", ["courses/8913", ...weekly]],
  ["形策", ["campus/9833", "campus/9273"]],
  ["第44次CCF CSP认证", ["campus/9773"]],
  ["CET", ["campus/9893"]],
  ["教学楼A、B区", ["campus/9913"]],
  ["经济学原理", ["campus/9323"]],
  ["线性代数与解析几何", ["campus/9713"]],
  ["AI大模型及其应用", ["campus/9353"]],
  ["大学英语分级考试", ["campus/9193"]],
  ["体育补缓考.xlsx", ["campus/9163"]],
  ["补缓考安排.xlsx", ["campus/9143"]],
  ["补退选", selection],
  ["本科生选课操作指南.pdf", selection],
  ["研究生新生上课必读", ["courses/9113"]],
];
const paraphrase = [
  ["补退选截止时间", selection],
  ["退课名额释放", selection],
  ["CSP统一缴费截止", ["campus/9773"]],
  ["CSP个人缴费报名", ["campus/9773"]],
  ["英语六级准考证打印", ["campus/9893"]],
  ["考试教学楼封闭", ["campus/9913"]],
  ["线性代数上机教室", ["campus/9713"]],
  ["大模型选修课选课", ["campus/9353"]],
  ["形势政策上课时间", ["campus/9833", "campus/9273"]],
  ["研究生课程重修选课", ["courses/9003"]],
  ["研究生期末考试周", ["courses/8913"]],
  ["日语听力耳机", ["campus/9143"]],
];

const multi = [
  [["考试周", "期末考试", "考试安排"], ["courses/8913", ...weekly]],
  [["CSP", "报名", "统一缴费"], ["campus/9773"]],
  [["四、六级", "考试", "考前提示"], ["campus/9893"]],
  [["退课", "释放容量"], selection],
  [["形势与政策", "上课安排"], ["campus/9833", "campus/9273"]],
  [["研究生", "重修", "选修"], ["courses/9003"]],
];

// 独立复现 8ac8e59 的三路检索，避免在生产路径里保留旧版开关。
const aliases = {
  考试周: ["期末考试", "考试安排", "校内本科考试"], 本科生考试: ["本科考试"],
  本科考试: ["本科生考试"], 形策: ["形势与政策"], 补退选: ["补选", "退选"],
};
function baseline(rows, terms, scope) {
  const words = terms.map(t => t.normalize("NFKC").toLowerCase().replace(/\s+/g, ""));
  const extra = [...new Set(words.flatMap(word => Object.entries(aliases).flatMap(([key, values]) =>
    word.includes(key) ? values.map(value => word.replace(key, value)) : [])))];
  const priority = (a, b) => Number(scope.matches(b.title)) - Number(scope.matches(a.title));
  function rank(words, byDate, limit) {
    const matches = rows.flatMap(row => {
      const hits = words.filter(w => row.heading.includes(w) || row.content.includes(w));
      return hits.length ? [{ row, count: hits.length, titles: hits.filter(w => row.heading.includes(w)).length }] : [];
    });
    if (!byDate) matches.sort((a, b) => priority(a.row, b.row) || b.count - a.count || b.titles - a.titles);
    return matches.slice(0, limit).map(m => m.row);
  }
  return [...new Set([...rank(words, false, 10), ...rank(words, true, 5), ...rank(extra, false, 5)])]
    .sort(priority).map(r => r.key);
}

function metrics(samples) {
  const mean = fn => +(samples.reduce((sum, ranks) => sum + fn(ranks), 0) / samples.length).toFixed(4);
  const recall = k => mean(ranks => ranks.filter(r => r && r <= k).length / ranks.length);
  return { recall10: recall(10), recall20: recall(20), mrr: mean(ranks => Math.max(...ranks.map(r => r ? 1 / r : 0))) };
}

const db = new DatabaseSync(join(dataDir, "notices.sqlite"), { readOnly: true });
const index = new NoticeIndex(dataDir, { readOnly: true });
try {
  const version = () => db.prepare("PRAGMA data_version").get().data_version;
  const before = version();
  const rows = db.prepare("SELECT key, title, heading, content FROM notices ORDER BY date DESC, key DESC").all();
  const calendar = academicCalendar(new Date("2026-12-12T12:00:00+08:00"));
  const v2 = [], v3 = [], times = [];
  let lost = 0, missedRequired = 0;
  for (const [term, targets] of [...exact, ...paraphrase, ...multi]) {
    if (targets.some(key => !rows.some(r => r.key === key))) throw new Error("缺少标注通知，请检查本机公开通知库。");
    const terms = [term].flat();
    const scope = noticeScope(terms.join(" "), calendar);
    const ranks = keys => targets.map(key => keys.indexOf(key) + 1);
    const old = ranks(baseline(rows, terms, scope));
    const start = performance.now();
    const hits = index.search({ terms, scope });
    times.push(performance.now() - start);
    const next = ranks(hits.map(h => h.key));
    if (v2.length < exact.length) lost += old.filter((rank, i) => rank && !next[i]).length;
    if (["补退选截止时间", "退课名额释放", "CSP统一缴费截止"].includes(term) && !next[0]) missedRequired++;
    v2.push(old);
    v3.push(next);
    console.log(JSON.stringify({ id: v2.length, targets, v2: old, v3: next }));
  }
  if (before !== version()) throw new Error("评估期间通知库发生变更，请在同步完成后重新运行。");
  const coldMs = times.shift();
  times.sort((a, b) => a - b);
  const a = metrics(v2), b = metrics(v3);
  console.log(JSON.stringify({ documents: rows.length, queries: v2.length, exact: exact.length, lost, missedRequired, v2: a, v3: b,
    buildMs: +index.searchStats.buildMs.toFixed(2), sqliteKiB: index.searchStats.sqliteBytes / 1024,
    coldMs: +coldMs.toFixed(2), warmMedianMs: +times[Math.floor(times.length / 2)].toFixed(2) }));
  if (lost || missedRequired || b.recall10 <= a.recall10 || b.recall20 < a.recall20 || b.mrr <= a.mrr) process.exitCode = 1;
} finally {
  db.close();
  index.close();
}
