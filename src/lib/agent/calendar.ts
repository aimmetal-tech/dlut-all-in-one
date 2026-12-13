// 大连理工大学学期校历 https://www.dlut.edu.cn/ggfw/xqxl.htm
// 官网用两张图片发布三学期安排。start 是校历第 1 周周一，end 含考试周、排除寒暑假。
const terms = [
  { name: "2026-2027学年第一学期（2026年秋季）", start: "2026-08-31", end: "2027-01-10",
    exam: "2027-01-04", vacation: "寒假", until: "2027-02-21" },
  { name: "2026-2027学年第二学期（2027年春季）", start: "2027-02-22", end: "2027-06-20",
    exam: "2027-06-14", until: "2027-06-20" },
  { name: "2026-2027学年第三学期（2027年夏季小学期）", start: "2027-06-21", end: "2027-07-18",
    vacation: "暑假", until: "2027-08-29" },
];

function weekOf(day: string, start: string) {
  return 1 + Math.floor((Date.parse(day) - Date.parse(start)) / (7 * 86_400_000));
}

function describe({ name, start, end, exam }: typeof terms[number]) {
  const examWeek = exam ? { start: exam, end, week: weekOf(exam, start) } : undefined;
  const dates = `${start}至${end}` + (examWeek
    ? `，集中考试周为第${examWeek.week}周（${examWeek.start}至${examWeek.end}）`
    : "，小学期随堂考试");
  return { name, start, end, examWeek, dates };
}

export function academicCalendar(now: Date) {
  const time = now.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
  const today = time.slice(0, 10);
  const i = terms.findIndex(t => t.start <= today && today <= t.until);
  const clock = `北京时间 ${time}。`;
  if (i < 0) return { prompt: clock + "现有校历未覆盖今天，不能按往期公告推断当前学期或开学日期。" };

  const term = terms[i];
  const current = describe(term);
  const next = terms[i + 1] && describe(terms[i + 1]);
  const week = weekOf(today, term.start);
  const period = today > term.end
    ? `当前为${term.vacation}，至${term.until}，刚结束的是${term.name}。`
    : `当前是${term.name}，第${week}周${term.exam && today >= term.exam ? "（考试周）" : ""}。`;
  const nextName = next?.name ?? "2027-2028学年第一学期（2027年秋季）";
  const prompt = [
    clock, "大连理工大学校历：" + period,
    `${term.name}的教学及考试时间为${current.dates}。`,
    `下学期指${nextName}，${next ? `教学及考试时间为${next.dates}` : "具体起止日期待新校历确认"}。`,
  ].join("\n");
  return { prompt, current, next, nextName };
}

// 只排除标题明确冲突的学期，标题未写学期的通知仍由模型查阅正文判断。
export function matchesTerm(title: string, term: string) {
  const normalized = title.normalize("NFKC").replace(/\s/g, "").replace(/[—–~]/g, "-");
  const labels = [...normalized.matchAll(/(\d{4}-\d{4}学年)(第[一二三]学期|[春夏秋]季)?|(\d{4}年[春夏秋]季)/g)];
  return !labels.length || labels.some(([, year, semester, season]) =>
    season ? term.includes(season) : term.includes(year) && (!semester || term.includes(semester)));
}

export function noticeScope(question: string, calendar: ReturnType<typeof academicCalendar>) {
  const current = /(?:本|这一?个?)学期/.test(question);
  const next = /下一?个?学期/.test(question);
  if ((current && next) || /往年|往期|以往|历年|去年|前年|历史|参考|对比|比较|上一?个?学期|上学年/.test(question)) return;
  const name = next ? calendar.nextName : calendar.current?.name;
  if (!name) return;
  const explicit = /\d{4}\s*[-~—–～]\s*\d{4}学年|\d{4}年[春秋夏]季/.test(question);
  if (explicit && !matchesTerm(question, name)) return;
  return { name, strict: current || next || explicit, matches: (title: string) => matchesTerm(title, name) };
}
