import { setTimeout as delay } from "node:timers/promises";
import { isSourceFilter, sourceIds, sourceLabel } from "../notices/feed.ts";
import type { IndexedNotice } from "../notices/index.ts";
import type { Assistant } from "./assistant.ts";
import { toolLabels, type AgentTool, type ChatInput, type ToolStep } from "./chat.ts";
import type { buildHarness } from "./harness.ts";
import { remapCitations } from "./markdown.ts";
import type { Block, Tool } from "./model.ts";
import { identifierGroups } from "./rag.ts";
import { createRetrieval, read, search, validDate, type Evidence } from "./retrieval.ts";
import { scheduleContext, studentContext } from "./student.ts";

type Harness = ReturnType<typeof buildHarness>;
type Call = Extract<Block,{type:"tool_use"}>;
type Observation = { data:unknown; count?:number; error?:true; answer?:string };
const string = {type:"string"};
const strings = {type:"array",items:string};
const bool = {type:"boolean"};
const dates = {from:{...string,description:"起始日期 YYYY-MM-DD"},to:{...string,description:"结束日期 YYYY-MM-DD"}};

function tool(name:AgentTool, description:string, properties:Record<string,unknown>={},required:string[]=[]):Tool {
  return {name,description,input_schema:{type:"object",additionalProperties:false,properties,required}};
}

const list = tool("list_notices","浏览任意来源或指定栏目的最新公告、消息、文件。无明确主题的近况问题首选。纯列表用 display，按日期直接返回标题、来源与链接。需要归纳、筛选、比较或执行后续操作时用 inspect 再读原文。用户未指定具体日期和条数时省略 from、to、limit。",{
  ...dates,source:{type:"string",enum:[...sourceIds,"software"]},
  limit:{type:"integer",minimum:1,maximum:10,description:"默认 10 条"},
  purpose:{type:"string",enum:["display","inspect"]},
});
const wiki = tool("search_wiki","查询经原文验证的常规规则和办事流程。返回带引用编号的条款。具体学期、当前资格、时间和例外还须查询当期通知。",{query:string},["query"]);
const profile = tool("get_student_profile","获取当前用户的入学年份，回答个人身份问题或核对年级。姓名和学号由服务端直接显示。");
const timetable = tool("get_timetable","按北京时间查询本人当前学期的真实排课和空闲时段。判断撞课时先核对活动日期。可按日期范围筛选，省略则根据问题筛选。",dates);
const previous = tool("get_previous_answer","仅当用户明确要求缩写、改写或整理上条公开回答时使用，沿用返回的编号。不能作为新问题的事实依据。");
const follow = tool("manage_follow","处理本人明确提出的关注、订阅、提醒或参加指令。query 查列表。target 为已有关注名称或编号，topic 为关注主题。歧义用 ask。confirm、cancel、undo 只处理当前渠道的待确认或撤销。不要代用户决定关注。一次只操作一项。",{
  op:{type:"string",enum:["query","add","edit","pause","resume","remove","attend","ask","confirm","cancel","undo"]},
  topic:string,target:{type:"string",description:"用户给出的关注名称或序号"},clarification:string,
  once:bool,until:{...string,description:"关注到 YYYY-MM-DD，长期为空字符串"},
  include:strings,exclude:strings,instant:bool,eligibleOnly:bool,urgent:bool,qq:bool,
  digests:strings,hours:{type:"array",items:{type:"integer"}},
},["op"]);

export const agentTools = [list,search,read,wiki,profile,timetable,follow,previous];
const invalid = (data:string):Observation => ({data,error:true});

export function createAgentTools(input:ChatInput,harness:Harness,assistant:Assistant,signal:AbortSignal,now:Date) {
  const {index,trace}=assistant;
  const retrieval=createRetrieval(index,harness,signal,trace,assistant.vectors,identifierGroups(harness.data),assistant.observation?.measure);
  const {hits,selected,opened}=retrieval;
  const last=input.history.at(-1);
  let personal=false, previousUsed=false, publicLookup=false, managed=false, checked=false;
  const steps:ToolStep[]=[];
  const definitions=agentTools.filter(t=>{
    if(t===list)return !!index.list;
    if(t===profile || t===timetable)return !!assistant.student;
    if(t===wiki)return !!assistant.wiki;
    if(t===follow)return !!assistant.follow;
    if(t===previous)return !!last?.publicAnswer;
    return true;
  });

  async function fresh(article:IndexedNotice) {
    return !article.version || !index.current || await index.current(article.key,article.version);
  }

  function cite(article:IndexedNotice,snippet:string) {
    const existing=selected.get(article.key);
    if(existing)return existing;
    const evidence:Evidence={article,number:selected.size+1,snippet};
    selected.set(article.key,evidence);
    return evidence;
  }

  async function observe(call:Call,round:number,only:boolean):Promise<Observation> {
    const {name,input:args}=call;
    const definition=definitions.find(t=>t.name===name);
    if(!definition || !args || typeof args!=="object" || Array.isArray(args))return invalid("工具或参数无效，请检查可用工具。");
    const fields=definition.input_schema.properties as Record<string,unknown>;
    if(Object.keys(args).some(k=>!Object.hasOwn(fields,k)))return invalid("工具包含未知参数。");
    const params=args as Record<string,unknown>;
    const {from,to,source,limit=10,purpose="display"}=params;
    if(!validDate(from)||!validDate(to)||(from && to && from>to))return invalid("请检查起止日期。");

    if(name===follow.name) {
      if(!only || managed)return invalid("关注操作请单独执行一次。");
      retrieval.localOnly();
      const outcome=await assistant.follow!(params);
      if(!outcome)return invalid("缺少用户明确的操作指令，未修改关注。");
      managed=true;
      return {data:outcome,answer:outcome};
    }
    if(name===profile.name || name===timetable.name) {
      personal=true;
      retrieval.localOnly();
      const table=name===timetable.name;
      const identity=harness.student;
      const request={
        personal:!!identity?.personal,profile:!table,timetable:table,
        name:!table && !!identity?.name,number:!table && !!identity?.number,grade:!table && !!identity?.grade,
      };
      const data=await assistant.student!(request);
      if(data.unavailable)return {data:data.unavailable,error:true,answer:only && request.personal ? data.unavailable : undefined};
      if(table){
        if(!data.timetable)return invalid("课表尚不可用，不能判断空闲。");
        const range=from||to?{start:from??to!,end:to??from!}:undefined;
        return {data:scheduleContext(data.timetable,input.question,now,range)};
      }
      if(!data.profile)return invalid("暂时没有教务档案。");
      const {summary}=studentContext(request,data,input.question,now);
      return {data:{enrollmentYear:data.profile.studentNumber.match(/^(?:19|20)\d{2}/)?.[0]??null},
        answer:only && request.personal && !identity?.timetable && summary ? summary : undefined};
    }

    if(name===previous.name){
      if(!last?.publicAnswer || selected.size || previousUsed || !/缩短|简短|简洁|简化|概括|总结|精简|改写|改成|换成|压缩|整理|清单|表格|列成|重写|翻译|简要|再短/.test(input.question)){
        return invalid("仅支持明确改写同端上一条公开回答。");
      }
      const items:IndexedNotice[]=[];
      for(const ref of last.references) {
        const article=await index.read(ref.key);
        if(!article || !ref.version || article.version!==ref.version || !await fresh(article))return invalid("上条来源有变化，请重新核对原文。");
        items.push(article);
      }
      if(!items.length)return invalid("上次没有公开来源。");
      const mapping=new Map(last.references.map((r,i)=>[r.number,cite(items[i],r.title).number]));
      const text=remapCitations(last.publicAnswer,mapping,input.channel==="qq");
      previousUsed=true;
      return {data:{answer:text},count:items.length};
    }

    publicLookup=true;
    if(!checked) {
      const sync=typeof assistant.sync==="function"?assistant.sync():assistant.sync;
      if(sync && !await index.hasContent()) {
        await Promise.race([sync,delay(15000,undefined,{signal,ref:false})]);
      }
      if(!await index.hasContent())return invalid("通知库暂无可用内容，稍后再试。");
      checked=true;
    }
    if(name===list.name) {
      if((source!==undefined && !isSourceFilter(source)) || typeof limit!=="number" || !Number.isInteger(limit)
        || limit<1 || limit>10 || (purpose!=="display" && purpose!=="inspect"))return invalid("请检查栏目、列表用途和条数。");
      // 工具由模型选择。直接展示时只接受用户实际限定的日期和条数。
      const question=input.question.normalize("NFKC").replace(/\s/g,"");
      const count=question.match(/(\d+|[一二两三四五六七八九十])(?:条|篇|则|份|个(?!月|学期|小时|星期|礼拜))/)?.[1];
      const requested=count && (Number(count) || "一二三四五六七八九十".indexOf(count.replace("两","二"))+1);
      const bounded=purpose==="inspect" || /[0-9一二两三四五六七八九十]个?(?:天|日|号|周|月|年|小时|星期|礼拜)|\d{1,2}[-./]\d{1,2}|(?:今|昨|前)天|(?:本|这|上)个?(?:周|月|学期)|周[一二三四五六日天]|今年|去年/.test(question);
      const latest=await index.list!({source,from:bounded?from:undefined,to:bounded?to:undefined,
        limit:purpose==="inspect"?limit:Math.min(requested||10,10)});
      for(const item of latest)hits.set(item.key,{...item,snippet:"",matchedTerms:[],bm25:null,matchType:"latest",ranks:{}});
      const data=latest.map(({key,title,source,date})=>({key,title,source:sourceLabel(source),date}));
      if(!only || purpose==="inspect" || selected.size || personal)return {data,count:data.length};
      const lines:string[]=[];
      for(const article of latest) {
        const ref=cite(article,article.title);
        lines.push(`${article.date} · ${sourceLabel(article.source)} · ${article.title} [${ref.number}]`);
      }
      return {data,count:lines.length,answer:lines.length ? lines.join("\n") : undefined};
    }
    if(name===wiki.name) {
      const query=params.query;
      if(typeof query!=="string" || !query.trim() || query.length>300)return invalid("请给出简短的规则问题。");
      const rules=await assistant.wiki!(query);
      const data=[];
      for(const r of rules){
        if(r.article.version!==r.evidence.version || !await fresh(r.article))continue;
        const {number}=cite(r.article,r.evidence.location+" · "+r.rule);
        if(!hits.has(r.article.key))hits.set(r.article.key,{...r.article,snippet:r.rule,matchedTerms:[],bm25:null,matchType:"exact",ranks:{}});
        data.push({number,key:r.article.key,title:r.article.title,date:r.article.date,scope:r.scope,rule:r.rule,location:r.evidence.location});
      }
      return {data,count:data.length};
    }
    if(name===search.name && Array.isArray(params.terms) && !params.terms.length)return invalid("浏览最新列表请用 list_notices。");
    if(name===read.name && Array.isArray(params.keys) && params.keys.length<=3) {
      const refs=harness.reference?[harness.reference]:harness.data.references;
      for(const key of params.keys){
        if(typeof key!=="string" || hits.has(key) || !refs.some(r=>r.key===key))continue;
        const [hit]=await index.search({key,terms:[]},signal);
        if(hit?.key===key)hits.set(key,hit);
      }
    }
    const result=await retrieval.run(call,round);
    if(result.type!=="tool_result")throw Error("检索工具未返回结果");
    if(result.is_error)return invalid(result.content);
    const data=JSON.parse(result.content);
    return {data,count:name===read.name?data.documents.length:data.length};
  }

  return {definitions,steps,selected,opened,fresh,retrieval,
    get personal(){return personal;}, get managed(){return managed;},get publicLookup(){return publicLookup;},
    async run(call:Call,round:number,only:boolean){
      const start=performance.now();
      const result=await observe(call,round,only).catch((error:unknown)=>{
        signal.throwIfAborted();
        if(call.name!==follow.name && error instanceof Error && (error.name==="TimeoutError" ||
          ("code" in error && ["57014","ETIMEDOUT","ECONNRESET"].includes(String(error.code))))) {
          return invalid("本次读取超时或连接中断。可以尝试其他来源，不能将故障解释成没有结果。");
        }
        throw error;
      });
      signal.throwIfAborted();
      if(Object.hasOwn(toolLabels,call.name)) {
        const step:ToolStep={tool:call.name as AgentTool,ms:Math.round(performance.now()-start),
          ...(result.count!==undefined?{count:result.count}:{}),...(result.error?{failed:true}:{})};
        steps.push(step);
        trace?.({round,ms:step.ms,step});
      }
      return result;
    },
  };
}
