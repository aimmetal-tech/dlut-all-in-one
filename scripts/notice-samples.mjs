// 固定目标与评估口径，供 V2、V3 和混合检索在同一快照上比较。
export const selection = ["campus/8953", "courses/8943", "campus/8933"];
export const weekly = ["campus/9923", "campus/9843", "campus/9803"];
export const exact = [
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
export const paraphrase = [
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

export const multi = [
  [["考试周", "期末考试", "考试安排"], ["courses/8913", ...weekly]],
  [["CSP", "报名", "统一缴费"], ["campus/9773"]],
  [["四、六级", "考试", "考前提示"], ["campus/9893"]],
  [["退课", "释放容量"], selection],
  [["形势与政策", "上课安排"], ["campus/9833", "campus/9273"]],
  [["研究生", "重修", "选修"], ["courses/9003"]],
];

export function metrics(samples) {
  const mean = fn => +(samples.reduce((sum, ranks) => sum + fn(ranks), 0) / samples.length).toFixed(4);
  const recall = k => mean(ranks => ranks.filter(r => r && r <= k).length / ranks.length);
  return { recall10: recall(10), recall20: recall(20), mrr: mean(ranks => Math.max(...ranks.map(r => r ? 1 / r : 0))) };
}
