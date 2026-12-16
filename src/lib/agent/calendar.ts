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

// 按目标周查找所属学期。寒暑假和校历外只保留日期，不沿用上学期的周次。
export function relativeWeek(text: string, now: Date) {
  const offsets = new Set([...text.matchAll(/(上|下|本|这)周/g)].map(([, word]) =>
    word === "上" ? -7 : word === "下" ? 7 : 0));
  if (offsets.size !== 1) return;
  const [offset] = offsets;
  const today = new Date(now.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }));
  const monday = today.getTime() + (offset - (today.getUTCDay() + 6) % 7) * 86_400_000;
  const start = new Date(monday).toISOString().slice(0, 10);
  const end = new Date(monday + 6 * 86_400_000).toISOString().slice(0, 10);
  const term = terms.find(t => t.start <= start && end <= t.end);
  return { start, end, semester: term?.name, week: term && weekOf(start, term.start) };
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

// 将“2026年春季”和“2025-2026学年第二学期”解析为同一学期，不推算校历外的起止日期。
export function semesterLabel(text: string) {
  const match = /(\d{4})-(\d{4})学年(?:第([一二三])学期|([春秋夏])季)?|(\d{4})年(?:的?(?:开发区|盘锦|主|凌水)校区)?的?([春秋夏])季/
    .exec(text.normalize("NFKC").replace(/\s/g, "").replace(/[—–~]/g, "-"));
  if (!match) return;
  const [, from, to, number, label, year, season] = match;
  const term = number ? "一二三".indexOf(number) + 1 : label || season ? "秋春夏".indexOf(label || season) + 1 : undefined;
  const start = from ? Number(from) : Number(year) - Number(term !== 1);
  const academicYear = from ? from + "-" + to : start + "-" + (start + 1);
  if (!term) return { academicYear, name: academicYear + "学年" };
  const part = "秋春夏"[term - 1] + "季";
  const name = academicYear + "学年第" + "一二三"[term - 1] + "学期（" + (start + Number(term !== 1)) + "年" + part + "）";
  return { academicYear, term, season: part, name };
}

export function noticeScope(question: string, calendar: ReturnType<typeof academicCalendar>) {
  const current = /(?:本|这一?个?)学期/.test(question);
  const next = /下一?个?学期/.test(question);
  if ((current && next) || /往年|往期|以往|历年|去年|前年|历史|参考|对比|比较|上一?个?学期|上学年/.test(question)) return;
  const explicit = semesterLabel(question);
  const name = explicit?.name ?? (next ? calendar.nextName : calendar.current?.name);
  if (!name) return;
  return termScope(name, current || next || !!explicit);
}

export function termScope(name: string, strict: boolean) {
  const explicit = semesterLabel(name);
  if (explicit && !explicit.term) {
    return { name, strict, matches(title: string) {
      const label = semesterLabel(title);
      return !label || label.academicYear === explicit.academicYear;
    } };
  }
  return { name, strict, matches: (title: string) => matchesTerm(title, name) };
}
