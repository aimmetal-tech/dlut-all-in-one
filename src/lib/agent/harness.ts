import { noticeScope, relativeWeek, semesterLabel, type academicCalendar } from "./calendar.ts";
import { historyLimit, type ChatInput, type Reference } from "./chat.ts";
import { studentRequest } from "./student.ts";

type Calendar = ReturnType<typeof academicCalendar>;
const topics: [string, RegExp][] = [
  ["CCF CSP 认证", /\bcsp\b|ccfcsp/i],
  ["英语四、六级考试", /四[、和]?六级|四级|六级|\bcet[46]?\b/i],
  ["形势与政策", /形策|形势[与和]?政策/],
  ["考试周", /考试周/],
  ["选课", /选课|补退选|退选|退课|补选|预选|正选|捡漏|课退掉|选的人太多/],
  ["本科考试安排", /本科生?考试|第\s*\d+\s*周.*考试/],
  ["补缓考", /补缓考|补考|缓考/],
  ["考试安排", /[上本这下]周.*考试/],
];
const intents: [string, RegExp][] = [
  ["查看附件", /附件|下载/],
  ["查询截止时间", /截止|结束|最晚|哪天前|几点前/],
  ["查询开始时间", /开始|什么时候开/],
  ["查询地点", /地点|哪里|哪儿|在哪|哪个教室/],
  ["查询时间", /哪天|几号|时间|什么时候|啥时候/],
];
const follow = /^(那|再问|这个|这[几两一]|刚才|上面|它|还有|如果|改成|我是说|不是|换成)|呢[?？]?$|第[一二三四五\d]+[条篇个份]/;
const reset = /换个?话题|另外一件|重新问|改问/;

function fields(text: string, calendar: Calendar) {
  text = text.replace(/^.*(?:改成|换成|我是说|不是.+?[,， ]+是)/, "");
  const topic = topics.find(([, pattern]) => pattern.test(text))?.[0];
  const intent = intents.find(([, pattern]) => pattern.test(text))?.[0];
  const ug = /本科/.test(text), grad = /研究生|硕士|博士/.test(text);
  const audience = ug === grad ? undefined : ug ? "本科生" : "研究生";
  const scope = noticeScope(text, calendar);
  const semester = scope?.strict ? scope.name : undefined;
  return { topic, intent, audience, semester, scope };
}

function ordinal(value: string | undefined) {
  if (!value) return;
  return Number(value) || "一二三四五六七八九十".indexOf(value) + 1;
}

// 只沿明确追问回溯，旧回答的事实和编号永远不作为本轮证据。
export function buildHarness({ question, history, pinned }: ChatInput, calendar: Calendar, now: Date) {
  const current = fields(question, calendar);
  const number = ordinal(question.match(/第\s*([一二三四五六七八九十\d]+)\s*[条篇]/)?.[1]);
  const file = ordinal(question.match(/第([一二三四五六七八九十\d]+)[个份]?附件/)?.[1]);
  const { scope, ...context } = current;
  const origins: Record<string, string> = {};
  const keys = ["topic", "intent", "audience", "semester"] as const;
  for (const k of keys) if (current[k]) origins[k] = "question";
  let previous: string | undefined;
  let references: Reference[] = [];
  const paymentFollowUp = /学院帮忙|统一缴费|个人缴费|自己付/.test(question) && /CSP/i.test(history.at(-1)?.question ?? "");
  const personalFollowUp = /^那?(?:[和跟与对]我|适合我|适用于我|我能参加|我可以参加|我符合|我呢|会撞课|有冲突|这[条场次])/.test(question);
  if (!reset.test(question) && (pinned || number || follow.test(question.trim()) || file || paymentFollowUp || personalFollowUp)) {
    for (const prior of history.slice(-historyLimit).reverse()) {
      const known = fields(prior.question, calendar);
      const relevant = number ? prior.references.filter(r => r.number === number) : prior.references;
      const cited = fields(relevant.length === 1 ? relevant[0].title : "", calendar);
      const priorTopic = known.topic ?? cited.topic;
      if (current.topic && priorTopic && current.topic !== priorTopic && !number) break;
      if (!previous) {
        previous = prior.question;
        references = relevant;
        if (file && !number) references = references.filter(r => r.files.length >= file);
      }
      for (const k of keys) {
        if (context[k] || (k === "audience" && /本科.*研究生|研究生.*本科/.test(question))) continue;
        const value = known[k] ?? (k === "intent" ? undefined : cited[k]);
        if (!value) continue;
        context[k] = value;
        origins[k] = known[k] ? "history" : "citation";
      }
      if (reset.test(prior.question) || !follow.test(prior.question)) break;
    }
  }
  if (/辅修/.test(question) && context.topic === "选课") {
    context.topic = "辅修选课";
    origins.topic = "question";
  }
  const explicitWeek = question.match(/第\s*\d+\s*周/)?.[0];
  const relative = explicitWeek ? undefined : relativeWeek(question, now);
  const period = relative ? relative.start + "至" + relative.end : explicitWeek;
  const week = !current.semester || current.semester === relative?.semester ? relative?.week : undefined;
  const weekTerm = week ? "第" + week + "周" : undefined;
  if (relative && !current.semester) {
    context.semester = relative.semester;
    if (context.semester) origins.semester = "calendar";
    else delete origins.semester;
  }
  if (week) origins.week = "calendar";
  const identifiers = question.normalize("NFKC").match(/[A-Za-z]{2,}[-_]?\d+[A-Za-z\d]*|第\d+次|第\d+周|\d{4}[-./年]\d{1,2}[-./月]\d{1,2}日?|\b(?:CSP|CET)\b/gi) ?? [];
  if (pinned) references = [pinned];
  const student = studentRequest(question, previous, current.topic, !!references.length || !!context.topic);
  const related = student && !student.personal && !current.topic && personalFollowUp;
  const reference = pinned ?? ((number || file || related) && references.length === 1 ? references[0] : undefined);
  if (period) origins.period = period.startsWith("第") ? "question" : "calendar";
  if (identifiers.length) origins.identifiers = "question";
  if (references.length) origins.references = "citation";
  const campus = question.match(/开发区校区|主校区|盘锦校区/)?.[0];
  origins.campus = campus ? "question" : "service";
  const data = {
    ...context, semester: context.semester ? semesterLabel(context.semester) : undefined,
    campus: campus ?? "开发区校区", followUp: !!previous, previous, references,
    file, number, period, week, identifiers, origins,
  };
  function query(terms: string[], gaps: string[] = []) {
    const topic = context.topic ?? terms.slice(0, 3).join("、");
    const values = [question, topic && "事项：" + topic, context.intent && "查询目标：" + context.intent,
      context.semester, context.audience, (previous || campus) && data.campus,
      period, weekTerm, reference?.title ?? (!context.topic && references.length === 1 && references[0].title),
      file && reference?.files[file - 1],
      (!context.topic || origins.topic === "history") && previous];
    const extra = terms.filter(t => t !== weekTerm && !question.includes(t) && !topic.includes(t));
    if (gaps.length || (context.topic && extra.length)) values.push(extra.join("、"));
    return values.filter(Boolean).join("\n");
  }
  // 追问中沿用的学期只影响优先级，不能排除其他学期的公告。
  const target = !current.semester && context.semester && noticeScope(context.semester, calendar);
  const attendance = context.topic === "形势与政策" ? "所有年级的同学都可以去上《形势与政策》（形策）课。" : undefined;
  const courseRule = attendance ? `
形策听课规则优先适用。通知列出的年级和班级说明排课安排，不能据此限制其他年级听课。
用户只问哪些年级能去上课或本人能否跨年级听课时，原样回答“${attendance}”，无需引用通知。
同时询问具体安排时，明确说明所有年级都可以去上，按通知保留原排课对象、时间和地点，仅给通知中的事实标注引用。
听课资格不代表已选课、考勤有效或获得学分，这些事项须另有通知依据。` : "";
  const weeklyExam = relative && weekTerm && context.topic?.endsWith("考试安排")
    ? { start: relative.start, end: relative.end, label: weekTerm } : undefined;
  return { question, data, reference, query, attendance, courseRule, weekTerm, weeklyExam, student,
    scope: target && (relative || scope) ? { ...target, strict: !!relative } : scope };
}
