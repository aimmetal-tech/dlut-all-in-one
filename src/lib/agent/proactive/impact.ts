import { beijing, day } from "./dates.ts";
import { schedule, type Facts } from "./facts.ts";
import { normalize, type Profile } from "./match.ts";

export type Eligibility = "满足" | "不满足" | "信息不足";
export type Interval = {start:number;end:number};
export type Assessment = {
  eligibility:Eligibility; codes:string[]; school:boolean; profileVersion:number;
  level:"必办"|"相关"|"仅建议"|"不确定"|"无关"; advance?:number;
};

export function validSchool(p:Profile,now:number) {
  return p.synced && p.updated>0 && now-p.updated<day && (!p.term ||
    (p.term.start<=beijing(now) && beijing(now)<=p.term.end));
}

export function intervals(facts:Facts):Interval[] {
  return schedule(facts).events.flatMap(t=>t.precision==="minute" && t.end ? [{start:t.at!,end:t.end}]:[]);
}

function localTime(date:string,clock:string) {
  return Date.parse(date+"T"+clock+":00+08:00");
}

export function assessImpact(profile:Profile,facts:Facts,now:number,explicit:boolean,attending:boolean,
  calendar:Interval[]=[]):Assessment {
  const ready=validSchool(profile,now);
  const term=ready?profile.term:undefined;
  const {events,deadlines}=schedule(facts);
  const audience=facts.audience.join(" ");
  const text=facts.topic+" "+facts.actions.map(a=>a.text).join(" ");
  const attendance=/形策|形势与政策/.test(text) && /听课|上课|授课/.test(text) && !/选课|考勤|学分/.test(text);
  const codes:string[]=[];
  let missing=false, excluded=false, school=false;
  const check=(result:boolean|undefined,reason:string)=>{
    if (result===undefined) {missing=true;codes.push(reason+"待核实");}
    else if (!result) {excluded=true;codes.push(reason+"不符");}
    else codes.push(reason+"匹配");
  };
  // 以「级」为边界，避免把学年、毕业届次或报名日期当作入学年份。
  const cohorts=Array.from(normalize(audience).matchAll(
    /(不含|不包括|除去|除)?((?:19|20)\d{2})(?:级?[-~–—至到]((?:19|20)\d{2})级|级(及以后|及以前|及之后|及之前)?|(?=[、,和及](?:19|20)\d{2}))(除外)?/g
  ),([,exclude,start,end,direction,except])=>{
    const year=Number(profile.year);
    const matches=end ? year>=Number(start)&&year<=Number(end)
      :direction?.endsWith("后") ? year>=Number(start)
      :direction?.endsWith("前") ? year<=Number(start)
      :year===Number(start);
    return {denied:!!(exclude||except),matches};
  });
  if(attendance) codes.push("全年级适用");
  else if(cohorts.length){
    const allowed=cohorts.filter(rule=>!rule.denied);
    const included=!allowed.length || allowed.some(rule=>rule.matches);
    const denied=cohorts.some(rule=>rule.denied && rule.matches);
    check(profile.year ? included && !denied : undefined,"入学年份");
  } else if(/全年级|所有年级|各年级/.test(audience))codes.push("全年级适用");
  const levels=audience.match(/本科|硕士(?:研究生)?|博士(?:研究生)?|研究生/g);
  const level=profile.level.replace(/^(本科|硕士|博士)生$/,"$1");
  if (levels) check(!level || (profile.level==="研究生" && levels.some(l=>/硕士|博士/.test(l)) && !levels.includes("研究生")) ? undefined :
    levels.some(l=>l.startsWith(level) || (l==="研究生" && /硕士|博士/.test(level))),"培养层次");
  const majors=facts.audience.filter(s=>s.includes("专业") && !/不限专业|所有专业|各专业/.test(s));
  if (majors.length) check(profile.major ? majors.some(m=>normalize(m).includes(normalize(profile.major))) : undefined,"专业");
  const campuses=audience.match(/开发区校区|主校区|盘锦校区|凌水校区/g);
  if (campuses) check(profile.campus?campuses.includes(profile.campus):undefined,"校区");
  const classes=Array.from(audience.matchAll(/(?:教学班|班号)\s*[:：]?\s*([a-zA-Z\d_-]+)/g),m=>m[1]);
  const teachers=Array.from(audience.matchAll(/(?:教师|老师)\s*[:：]\s*([\u4e00-\u9fa5]{2,4})/g),m=>m[1]);
  const weeks=Array.from(audience.matchAll(/第\s*(\d+)\s*周/g),m=>Number(m[1]));
  const targetCourse=!attendance && !!(facts.courses.length || classes.length || teachers.length);
  const identifiers=facts.courses.filter(c=>/\d/.test(c));
  const courses=identifiers.length?identifiers:facts.courses;
  const matched:number[]=[];
  if (targetCourse) {
    school=true;
    const outOfTerm=term && events.some(t=>beijing(t.at!)<term.start || beijing(t.at!)>term.end);
    if (term && !outOfTerm) for (const [i,c] of term.courses.entries()) {
      if (courses.length && !courses.some(s=>[c.code,c.name,c.classCode].map(normalize).includes(normalize(s)))) continue;
      if (classes.length && !classes.includes(c.classCode)) continue;
      if (teachers.length && !teachers.some(s=>c.teachers.includes(s))) continue;
      if (weeks.length && c.published && !term.sessions.some(s=>s.courseIndex===i && weeks.includes(s.week))) continue;
      matched.push(i);
    }
    check(!term || outOfTerm || !term.courses.length ? undefined : !!matched.length,"课程");
  }
  if (targetCourse && term && matched.some(i=>!term.courses[i].published && term.courses[i].needsSchedule)) {
    missing=true;
    codes.push("排课未发布");
  }
  const personal=attending || !!matched.length || codes.includes("入学年份匹配") || codes.includes("专业匹配");
  if (attending) codes.push("已确认参加");
  if (/未(?:使用|享受|参加)过|仅限.{0,10}首次|尚未享受/.test(audience)) check(undefined,"既往使用情况");
  const required=personal && /务必|必须|须在|须于|应当|全体.{0,12}须|重新提交|重新报名/.test(text);
  const slots=intervals(facts);
  const busy=[...calendar];
  const needsTime=!!(slots.length || deadlines.length);
  if (term && needsTime) {
    school=true;
    for (const s of term.sessions) {
      const course=term.courses[s.courseIndex];
      if (!course.published || !course.needsSchedule || course.exempt) continue;
      const start=localTime(s.date,s.start);
      const end=localTime(s.date,s.end);
      if (end<=now || (matched.includes(s.courseIndex) && /调课|停课/.test(text))) continue;
      busy.push({start,end});
    }
    if (slots.length && term.courses.some(c=>!c.exempt && c.needsSchedule && !c.published)) {
      codes.push("部分排课未发布");
    }
  }
  if (slots.length && profile.synced && (!term || slots.some(s=>beijing(s.start)<term.start || beijing(s.start)>term.end))) {
    school=true;
    missing=true;
    codes.push("课表待更新");
  }
  const conflict=slots.some(s=>s.end>now && busy.some(b=>s.start<b.end && b.start<s.end));
  if (conflict) codes.push("与课程或已确认日程冲突");
  if (slots.length && targetCourse && !term) missing=true;
  const next=deadlines.find(d=>d>now);
  const near=next && busy.filter(b=>b.start<=next+3600000 && b.end>=next-3600000).sort((a,b)=>a.start-b.start)[0];
  if (near) codes.push("截止时间临近日程");
  if (required) codes.push("原文明确要求办理");
  const eligibility=excluded?"不满足":missing?"信息不足":"满足";
  const levelResult=excluded?"无关":missing?"不确定":required || (conflict && (personal || explicit))?"必办":
    explicit || personal?"相关":"仅建议";
  return {eligibility,level:levelResult,codes,school,profileVersion:profile.revision,
    advance:near?Math.max(now,near.start-3600000):undefined};
}
