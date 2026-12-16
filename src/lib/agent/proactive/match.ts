import type { Timetable } from "../../campus/types.ts";
import type { IndexedNotice } from "../../notices/index.ts";
import type { Model } from "../model.ts";
import { arrayOfStrings, locate, structured, strings, type Facts } from "./facts.ts";

export type Profile = {
  level: string; major: string; preferences: string;
  year?: string; campus:string; synced:boolean; updated:number; revision:number;
  term?: {start:string;end:string;semester:string;courses:Omit<Timetable["courses"][number],"credits">[];
    sessions:Timetable["sessions"]; periods:Timetable["periods"]};
};
export type Policy = {
  include: string[]; exclude: string[]; digests: string[]; hours: number[]; urgent: boolean; qq: boolean; instant?:boolean; eligibleOnly?:boolean;
};
export const defaults: Policy = {include:[],exclude:[],digests:["09:00","18:00"],hours:[24],urgent:false,qq:true,instant:false,eligibleOnly:false};
export type Follow = Policy & {
  id: string; text: string; once: boolean; until: string; created: number;
  status: "active"|"paused"|"finished"; locked: string | null; source:"user"|"suggestion"; revision:number;
};
export type Interest = Pick<Follow,"text"|"once"|"until"> & Partial<Policy>;
export type Match = {match:boolean; hit:string[]; excluded:string[]; evidence:string[]};
export const normalize = (s:string) => s.normalize("NFKC").toLowerCase().replace(/\s/g,"");

export function validPolicy(p:Policy) {
  return arrayOfStrings(p.include) && arrayOfStrings(p.exclude) &&
    [...p.include,...p.exclude].every(s=>s.length<=200) &&
    !p.include.some(s=>p.exclude.includes(s)) &&
    arrayOfStrings(p.digests) && p.digests.length>0 && p.digests.length<=6 &&
    p.digests.every(s=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s)) &&
    Array.isArray(p.hours) && p.hours.length<=8 && p.hours.every(h=>Number.isInteger(h) && h>0 && h<=720) &&
    (p.instant===undefined || typeof p.instant==="boolean") && (p.eligibleOnly===undefined || typeof p.eligibleOnly==="boolean") &&
    typeof p.urgent==="boolean" && typeof p.qq==="boolean";
}

export async function followsNotice(f:Follow, notice:IndexedNotice, facts:Facts, model:Model) {
  const result = await structured<Match>(model,`判断单个事项与用户明确关注是否语义匹配。须检查主题、所有包含条件和排除条件。
hit 列出命中的关注条件，excluded 列出触发的不符合条件，均直接复制关注中的文字。evidence 摘录该事项支持判断的连续原文。
证据不足、触发排除或只是相似主题都不能匹配。不推断身份或附件内容。`,
    {interest:f.text,include:f.include,exclude:f.exclude,title:notice.title,facts:{...facts,evidence:facts.evidence.map(q=>q.text)}},"matches",
    {match:{type:"boolean"},hit:strings,excluded:strings,evidence:strings});
  if (typeof result.match!=="boolean" || !arrayOfStrings(result.hit) || !arrayOfStrings(result.excluded) ||
      !arrayOfStrings(result.evidence)) throw new Error("语义判断格式无效");
  result.evidence = result.evidence.map(quote =>
    facts.evidence.some(q=>q.text.includes(quote)) ? quote : locate(notice,quote).text);
  if (result.match && (!result.evidence.length || !result.hit.length || result.excluded.length ||
      f.include.some(s=>!result.hit.includes(s)))) throw new Error("关注缺少匹配依据");
  return result;
}

export function preference(profile:Profile,facts:Facts) {
  return profile.preferences.split(/[,，、;；\n]/).find(p=>normalize(p).length>=2 &&
    normalize(facts.topic).includes(normalize(p)));
}
