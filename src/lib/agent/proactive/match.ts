import type { IndexedNotice } from "../../notices/index.ts";
import type { Model } from "../model.ts";
import { structured, type Facts } from "./facts.ts";

export type Profile = {
  level: string;
  major: string;
  preferences: string;
  year?: string;
  term?: { start: string; end: string; courses: string[] };
};
export type Follow = { id: string; text: string; once: boolean; until: string; created: number };
export const beijing = (now: number) => new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");

export function personalReason(profile: Profile, facts: Facts, now: number) {
  if (!facts.action || !facts.evidence.length || /公示|获奖|讲座|招募|竞赛/.test(facts.topic)) return;
  const audience = facts.audience.join(" ");
  const years = Array.from(audience.matchAll(/((?:19|20)\d\d)\s*级/g), m => m[1]);
  if (years.length && !years.includes(profile.year ?? "")) return;
  const levels = audience.match(/本科|硕士(?:研究生)?|博士(?:研究生)?|研究生/g)?.map(l => l.replace(/^(硕士|博士)研究生$/, "$1"));
  const level = profile.level.replace(/(本科|硕士|博士)生$/, "$1");
  if (levels && !levels.some(l => l === level || (l === "研究生" && /硕士|博士/.test(level)))) return;
  const majors = facts.audience.filter(s => /专业|学院/.test(s));
  if (majors.length && (!profile.major || !majors.some(m => m.includes(profile.major)))) return;
  const term = profile.term;
  const today = beijing(now);
  if (facts.courses.length) {
    if (term && term.start <= today && today <= term.end &&
        facts.courses.some(c => term.courses.some(s => normalize(c) === normalize(s)))) return "匹配你的课程";
    return;
  }
  if (/考试|考场|分周/.test(facts.topic + facts.action)) return;
  if (!/选课|退课|补选|缴费|确认|申请|报到|提交|注册|报名/.test(facts.topic + facts.action)) return;
  if (years.length) return "面向你的年级";
  if (majors.length) return "面向你的专业";
  if (profile.preferences.split(/[,，、;；\n]/).some(p => normalize(p).length >= 2 &&
    normalize(facts.topic).includes(normalize(p)))) return "匹配你的偏好";
}

export async function followsNotice(follow: Follow, notice: IndexedNotice, facts: Facts, model: Model) {
  const query = normalize(follow.text);
  const matter = normalize([notice.title, facts.topic, facts.action].join(" "));
  if (!/不含|排除|不要|除了|只要|但|仅|或者|以及/.test(query)) {
    if (matter.includes(query)) return true;
    const csp = /^csp(?:认证)?(报名)?$/.exec(query);
    if (csp) return matter.includes("csp") && (!csp[1] || matter.includes("报名"));
    if (/^[a-z]+\d+$/.test(query)) return facts.courses.some(c => normalize(c) === query);
  }
  const result = await structured(model,
    "仅当通知有明确原文证据满足用户关注的主题及限制时返回 true。不要推断附件内容或用户身份。",
    { interest: follow.text, title: notice.title, facts }, "matches", { match: "boolean" }) as { match: boolean };
  return result.match;
}
