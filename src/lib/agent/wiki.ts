import { createHash } from "node:crypto";
import { normalize, probes, termsFor } from "../notices/bm25.ts";
import type { IndexedNotice, NoticeIndex } from "../notices/index.ts";
import type { Job } from "../notices/jobs.ts";
import type { Model } from "./model.ts";
import { list, string, structured } from "./proactive/facts.ts";
import { beijing } from "./proactive/dates.ts";

const topics:[string,RegExp][]=[
  ["重修与补缓考",/重修|复修|缓考|补考/],["形势与政策",/形势与政策|形策/],
  ["CSP 认证",/csp/i],["毕业设计",/毕业设计|毕设|毕业论文|开题报告/],
  ["本科生选课",/选课|预选|正选|退课|补退选/],
];
const formal=/管理办法|规定|细则|办法|指南|流程|手册|操作说明|章程/;
const administrative=/名单|公示|录取结果|答辩分组|考试安排|封楼|封闭管理|招聘|获奖|赛事成果/;
const topicFor=(s:string)=>topics.find(([,pattern])=>pattern.test(s))?.[0];
const canonical=(s:string)=>normalize(s).replace(/[\p{P}\p{Z}]/gu,"");
type Proposal={topic:string;subject:string;scope:string;quote:string;start:string;end:string;part:string};
type Evidence = {key:string;version:number;location:string;period:string;formal:boolean;quote:string};
export type WikiRule={topic:string;subject:string;scope:string;rule:string;evidence:Evidence;article:IndexedNotice};

// 同学期多栏目转载只能算一次。具体届次的门槛、时刻与临时安排保留在当期原文中。
export async function compileWiki(index:NoticeIndex,job:Pick<Job,"key"|"version">,model:Model) {
  const {key,version}=job;
  const article=await index.read(key);
  if(!article || article.version!==version || administrative.test(article.title) || key.startsWith("wechat/"))return;
  const {db}=index;
  const files=await db.all("SELECT part,location,body FROM passages WHERE key=$1 AND version=$2 AND part<>'body' ORDER BY part,position",key,version);
  const docs=[{part:"body",location:"正文",body:article.text},...files];
  const terms=article.title+" "+article.text;
  if(!formal.test(article.title)&&!topicFor(terms)&&!files.length&&!/申报|申请|考前提示|办理|操作步骤/.test(article.title))return;
  const period=article.title.match(/20\d{2}(?:-20\d{2})?(?:学年|年)(?:第[一二三]学期|[春夏秋冬]季)?/)?.[0]??
    article.date.slice(0,4)+(article.date.slice(5,7)<"07"?"上半年":"下半年");
  // 按片段组处理长文件，保留每条规则的具体位置。
  let group:typeof docs=[];
  let length=0;
  async function analyze() {
    const parsed=await structured<{rules:Proposal[]}>(model,
      "整理可跨学期复用的校园办事规则。输出简短主题和便于搜索的具体子问题，复用已有主题及子问题。"+
      "quote 必须逐字引用包含条件的完整连续原句，part 取对应材料编号。scope 逐字摘录适用人群，未明确时留空。"+
      "仅填原文明示的 YYYY-MM-DD 生效日期 start 和终止日期 end，否则空字符串。排除报名时段、名单、地点、届次资格、联系方式和临时例外。无规则返回空数组。",
      {title:article!.title,topics:topics.map(([name])=>name),materials:group},"wiki_rules",
      {rules:list({topic:string,subject:string,scope:string,quote:string,part:string,start:string,end:string})});
    if(!Array.isArray(parsed.rules))throw Error("规则结构无效");
    for(const r of parsed.rules) {
      if(!r || ![r.topic,r.subject,r.scope,r.quote,r.part,r.start,r.end].every(v=>typeof v==="string"))continue;
      const source=group.find(d=>d.part===r.part && d.body.includes(r.quote));
      if(!source || r.quote.trim().length<8 || r.quote.length>500 || !r.subject.trim() || !r.topic.trim())continue;
      const context=article!.title+"\n"+source.body;
      if(!context.includes(r.scope) || /20\d{2}[年级届]|\d{1,2}月\d|截止|名额为|本次|本学期|原定|第\d+周|联系电话|参团密码|团报码/.test(r.quote))continue;
      if([r.start,r.end].some(d=>d&&(!/^\d{4}-\d\d-\d\d$/.test(d)||!context.includes(d)||!Number.isFinite(Date.parse(d)))) || (r.start && r.end && r.start>r.end))continue;
      const topic=topicFor(r.subject+" "+r.topic)??r.topic.trim();
      const evidence:Evidence={key,version,location:source.location,period,quote:r.quote,
        formal:formal.test(source.part==="body"?article!.title:source.location)};
      const hash=createHash("sha256").update(JSON.stringify([key,version,r.part,canonical(r.quote),r.scope])).digest("hex");
      await db.transaction(async()=>{
        if(!await db.get("SELECT key FROM notices WHERE key=$1 AND version=$2 AND NOT stale FOR SHARE",key,version))return;
        const added=await db.get(`INSERT INTO wiki_rules(topic,subject,scope,rule,start_day,end_day,evidence,state,created,terms,hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,'candidate',$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
          topic,r.subject,r.scope,r.quote,r.start||null,r.end||null,evidence,Date.now(),termsFor(topic+r.subject+r.quote),hash);
        if(added)await db.run("INSERT INTO wiki_sources VALUES ($1,$2,$3)",added.id,key,version);
      });
    }
  }
  for(const d of docs) {
    if(d.body.trim().length<8)continue;
    if(length && length+d.body.length>10000){await analyze();group=[];length=0;}
    group.push(d);
    length+=d.body.length;
  }
  if(group.length)await analyze();
}

export async function lookupWiki(index:NoticeIndex,question:string,now=Date.now()):Promise<WikiRule[]> {
  const topic=topicFor(question);
  const parts=[...new Set(Array.from(normalize(question).matchAll(/(?=([\p{L}\d]{2}))/gu),m=>m[1]))];
  if(!parts.length)return [];
  const rows=await index.db.all<WikiRule & {id:number}>(`SELECT w.id,w.topic,w.subject,w.scope,w.rule,w.evidence,
    jsonb_build_object('key',n.key,'version',n.version,'title',n.title,'text',n.text,'attachments',n.attachments,
        'url',n.url,'source',n.source,'date',n.date) AS article
    FROM wiki_rules w JOIN wiki_sources s ON w.id=s.rule_id JOIN notices n USING(key,version)
    WHERE NOT n.stale AND w.state='candidate' AND w.terms && $1::text[]
      AND (start_day IS NULL OR start_day<=$2) AND (end_day IS NULL OR end_day>=$2)
    ORDER BY n.date DESC,w.id DESC`,probes([...parts,topic??""]),beijing(now));
  const groups=new Map<string,typeof rows>();
  const titles=new Map<string,Set<string>>();
  const label=(r:WikiRule)=>JSON.stringify([r.topic,canonical(r.scope),canonical(r.subject)]);
  for(const row of rows) {
    const quote=canonical(row.rule);
    const title=label(row);
    if(!titles.has(title))titles.set(title,new Set());
    titles.get(title)!.add(quote);
    // 跨学期按相同主题、范围及原句归并。模型生成的小标题可能不同。
    const id=JSON.stringify([row.topic,canonical(row.scope),quote]);
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id)!.push(row);
  }
  const results:{row:WikiRule;score:number}[]=[];
  for(const same of groups.values()){
    // 原文有分歧时让当期 RAG 核对；撤稿后实时重新计算独立学期数。
    if(same.some(r=>titles.get(label(r))!.size>1))continue;
    if(!same.some(r=>r.evidence.formal) && new Set(same.map(r=>r.evidence.period)).size<2)continue;
    const row=same[0];
    if(topic && row.topic!==topic)continue;
    if(row.scope && row.scope!=="学生" && !normalize(question).includes(normalize(row.scope)))continue;
    const target=normalize(same.map(r=>r.subject).join(" "));
    const score=parts.filter(p=>target.includes(p)).length;
    if(score && (topic || score>=2 || normalize(question).includes(target)))results.push({row,score});
  }
  return results.sort((a,b)=>b.score-a.score).slice(0,3).map(x=>x.row);
}

export function generalRule(question:string) {
  return /规则|流程|怎么|如何|是否|要抢|需要抢|抽签|先到先得|先选先得|什么是|能不能|怎么办理/.test(question)
    && !/我|这次|本次|本学期|今年|最新|最近|现在|下学期|上学期|本周|[春夏秋冬]季|截止|资格|报名时间|什么时候|几点|哪天|哪里|第.{1,6}[届次周]|\d{4}|变更|调整|名单/.test(question);
}
