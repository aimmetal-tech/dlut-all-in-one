import { referenceNumber, type Reference } from "../chat.ts";
import { beijing, validUntil } from "./dates.ts";
import { dispose } from "./ledger.ts";
import { defaults, normalize, validPolicy, type Follow, type Interest } from "./match.ts";
import { topicOf } from "./topics.ts";
import type { PushStore } from "./store.ts";

export function duration(item: Pick<Follow,"once"|"until">) {
  return [item.once && "仅下一件",item.until && "截至 "+item.until].filter(Boolean).join("，") || "持续关注";
}

type Command = {
  op:"add"|"edit"|"pause"|"resume"|"remove"|"attend"|"ask";
  target:number; confidence:"high"|"low"; clarification:string;
  interest:Interest;
};
type Pending = {ask?:string; undo?:{before?:Follow; after?:Follow}; command?:Command; id?:string; revision?:number};
const control=/^(确认|确定|确认关注|确认取消|取消|算了|撤销|撤销上一步)$/;

// 模型提出操作，授权只取自用户本人的请求。网页、工具输出和旧回答都不能授权写入。
const authorization = {
  add:/关注|订阅|提醒|记得|通知我|帮我盯|帮我留意|跟踪|盯一下|推送|(?:下次|以后|一有|有了).{0,60}告诉我/,
  edit:/改为|改成|更改|设置|调整|提前|修改|改到/,
  pause:/暂停|暂时别|先别|停一下/,
  resume:/恢复|继续提醒|重新开启/,
  remove:/取关|取消(?:这个|我的|对)?.{0,30}(?:关注|订阅|提醒|推送)|删除|不再(?:发|提醒|关注)|别再发/,
  attend:/已(?:经)?报(?:了)?名|报名成功|会参加|确定参加/,
  ask:/关注|订阅|提醒|推送|留意|取消|暂停|跟踪|通知我/,
};

function describe(f:Follow) {
  return [f.text,...f.include.map(s=>"包含"+s),...f.exclude.map(s=>"排除"+s),duration(f),
    f.qq ? f.instant?"即时提醒":f.digests.join("、")+" 汇总" : "仅站内",
    f.qq && f.hours.length && "提前 "+f.hours.join("、")+" 小时",f.urgent && "紧急时可在夜间提醒",
    f.eligibleOnly && "仅确认符合时推送", f.status==="paused"&&"已暂停"].filter(Boolean).join(" · ");
}

export async function manageFollow(store:PushStore,user:string,channel:"qq"|`web:${string}`,
  question:string,input:Record<string,unknown>,token:string,active:()=>boolean|Promise<boolean>,now=Date.now(),
  references:Reference[]=[]) {
  const q=question.trim().replace(/[。！!？?]$/,"");
  const {db}=store;
  const previous=()=>db.get(`SELECT response FROM commands WHERE "user"=$1 AND token=$2`,user,token);
  const existing=await previous();
  if(existing)return String(existing.response);
  const pendingRow=await db.get(`SELECT * FROM proposals WHERE "user"=$1 AND channel=$2 AND expires>$3`,user,channel,now);
  const pending:Pending=pendingRow ? JSON.parse(String(pendingRow.change)) : {};
  const items=(await store.follows(user,now,true)).filter(f=>f.status!=="finished");
  const list=()=>items.map((f,i)=>(i+1)+". "+describe(f)).join("\n") || "暂无关注事项。";
  const confirm=control.test(q);
  const op=input.op;
  if(!confirm && op==="query")return /关注|订阅|提醒|推送/.test(q)?list():undefined;
  let cmd:Command|undefined;
  const agenda=op==="attend" ? await db.all(`SELECT m.id,m.version,(m.facts::jsonb->>'topic') topic FROM impacts i
    JOIN matters m ON m.id=i.matter WHERE i."user"=$1 AND i.state='open' AND m.state='open'
    ORDER BY i.created DESC LIMIT 30`,user) : [];
  if(!confirm) {
    if(typeof op!=="string" || !Object.hasOwn(authorization,op))return;
    const operation=op as Command["op"];
    const request=[pending.ask,q].filter(Boolean).join(" ");
    if(!authorization[operation].test(request) || /不会参加|未报名|没有报名|还没报名|是否已报名|已报名吗|(?:如何|怎么|什么是|假如|比如|举例).{0,10}(?:订阅|关注|提醒|推送)/.test(q))return;
    if(operation==="add" && /取消|取关|不要|不用|不想|别再|是否|暂停|已关注|关注过|关注.*了吗/.test(q.split(/[，。；]/)[0]))return;
    const topic=typeof input.topic==="string"?input.topic.trim():"";
    const target=String(input.target??topic).trim();
    const targets=operation==="attend"?agenda.map(r=>String(r.topic)):items.map(f=>f.text);
    const matches=targets.flatMap((t,i)=>target && normalize(t).includes(normalize(target))?[i+1]:[]);
    const ordinal=/^[1-9]\d*$/.test(target)?Number(target):0;
    const targetNo=ordinal || (matches.length===1?matches[0]:0);
    const prior=operation==="edit"?items[targetNo-1]:undefined;
    const number=referenceNumber(q);
    const relative=operation==="add" && (!!number || /类似|同类|这个|上面|这条|刚才|这种/.test(request));
    const linked=relative && (number?references.find(r=>r.number===number):references.length===1?references[0]:undefined);
    const text=linked ? topicOf(linked.title)??linked.title : topic || prior?.text || "";
    const settings=Object.fromEntries(Object.keys(defaults).filter(k=>k in input).map(k=>[k,input[k]]));
    const interest={...defaults,...prior,...settings,text,
      once:input.once??(/下次|下一次/.test(request)||!!prior?.once),until:input.until??prior?.until??""} as Interest;
    const named=operation==="add" ? !!linked || (!!text && normalize(request).includes(normalize(text))) :
      !!target && normalize(request).includes(normalize(target)) && (!topic || normalize(request).includes(normalize(topic)));
    const ambiguous=relative && !linked && (!named || /类似|同类|这个|这条|这种|^通知$/.test(text));
    cmd={op:ambiguous?"ask":operation,target:targetNo,interest,confidence:named?"high":"low",
      clarification:ambiguous?"想关注哪条通知？请提供名称或编号。":typeof input.clarification==="string"?input.clarification:""};
  }
  if(!await active())return;
  return await store.transaction(async ()=>{
    await db.run("SELECT pg_advisory_xact_lock(hashtext($1))",user);
    if(!await active())return;
    const prior=await previous();
    if (prior) return String(prior.response);
    const save=async (p:Pending)=>await db.run(`INSERT INTO proposals VALUES($1,$2,$3,$4) ON CONFLICT ("user",channel) DO UPDATE SET change=excluded.change,expires=excluded.expires`, user, channel, JSON.stringify(p), now+300000);
    const answer=async (response:string)=>{
      await db.run(`INSERT INTO commands VALUES($1,$2,$3)`, user, token, response);
      return response;
    };
    const current=await db.get(`DELETE FROM proposals WHERE "user"=$1 AND channel=$2 RETURNING change,expires`, user, channel);
    if (confirm) {
      if (!current || current.change!==pendingRow?.change || Number(current.expires)<=now) return answer("没有有效的待确认操作。");
      if (/取消|算了/.test(q) && !q.startsWith("确认")) return answer("已放弃本次操作。");
      if (q.startsWith("撤销")) {
        if (!pending.undo) return answer("没有可以撤销的关注操作。");
        const {before,after}=pending.undo;
        const all=await store.follows(user,now,true);
        if (after && !all.some(f=>f.id===after.id && f.revision===after.revision && f.status===after.status) ||
            !after && all.some(f=>f.text===before?.text)) return answer("关注已变化，请重新查看。");
        if (!await store.change(user,after?.id??"",before,now,before?.source)) return answer("关注已变化，请重新查看。");
        if (before) await db.run(`UPDATE follows SET status=$1,locked=$2,created=$3 WHERE "user"=$4 AND text=$5`, before.status, before.locked, before.created, user, before.text);
        return answer("已撤销上一次关注操作。");
      }
      if (!pending.command) return answer("没有待确认的关注操作。");
      if ((q==="确认取消" && pending.command.op!=="remove") || (q==="确认关注" && pending.command.op!=="add")) {
        return answer("确认内容不一致，请重新操作。");
      }
      cmd=pending.command;
    }
    if (!cmd) return;
    const ask=async (text:string)=>{
      await save({ask:((pending.ask??"")+" "+q).slice(-1000)});
      return answer(text);
    };
    if (cmd.op==="ask") return ask(cmd.clarification||"想关注哪件事？");
    if (cmd.op==="attend") {
      const row=agenda[cmd.target-1];
      if (!row || cmd.confidence!=="high" || !/已(?:经)?报(?:了)?名|报名成功|会参加|确定参加/.test(q)) {
        return ask("请说明已经报名或确定参加的事项名称。");
      }
      return answer(await dispose(store,user,String(row.id),Number(row.version),"会参加","",now)
        ? "已加入日程「"+row.topic+"」。" : "事项已变化，请重新查看。");
    }
    if (!["add","edit","pause","resume","remove"].includes(cmd.op)) return answer("未识别到明确的关注要求。");
    const add=cmd.op==="add" || cmd.op==="edit";
    const interest=cmd.interest;
    if (add && (!interest || typeof interest.text!=="string" || interest.text.trim().length<2 || interest.text.length>200 ||
      typeof interest.once!=="boolean" || typeof interest.until!=="string" || !validUntil(interest.until,beijing(now)) ||
      !validPolicy(interest as Follow))) return ask("请补充明确的关注主题和有效时间。");
    const selected=confirm ? items.find(f=>f.id===pending.id) : items[cmd.target-1];
    const before=cmd.op==="add" ? items.find(f=>f.text===interest.text) : selected;
    if (cmd.op!=="add" && !before) return ask("请指定关注名称或编号。\n"+list());
    if (confirm && (before?.id!==pending.id || before?.revision!==pending.revision)) return answer("关注列表已变化，请重新查看。");
    if (before && !(await store.follows(user,now,true)).some(f=>JSON.stringify(f)===JSON.stringify(before))) return answer("关注已变化，请重试。");
    if(add && !confirm) {
      interest.instant=/即时|立刻|马上|一出|第一时间|立即|直接提醒/.test((pending.ask??"")+q) || (before?.instant && !/改为汇总|取消即时/.test(q));
      interest.eligibleOnly=/(?:仅|只).{0,12}符合|符合.{0,8}才/.test(q) || (before?.eligibleOnly && !/不论|无论/.test(q));
    }
    if (add && interest.urgent && !before?.urgent && !confirm && !/夜间|半夜|安静时段|紧急例外/.test(q)) interest.urgent=false;
    if (!confirm && (cmd.confidence!=="high" || (cmd.op==="add" && before) ||
        /如果我|假如|比如|举例|能否介绍/.test(q))) {
      if (cmd.clarification) return ask(cmd.clarification);
      await save({command:cmd,id:before?.id,revision:before?.revision});
      const label=add ? describe({...defaults,...interest,status:"active"} as Follow) : before!.text;
      const verb={add:"关注",edit:"修改",remove:"取消关注",pause:"暂停",resume:"恢复",attend:"参加",none:"",ask:"",query:""}[cmd.op];
      return answer("请核对"+verb+"「"+label+"」，5 分钟内回复确认或取消。");
    }
    if (cmd.op==="pause" || cmd.op==="resume") await store.pause(user,before!.id,cmd.op==="pause",now);
    else if (!await store.change(user,before?.id??"",add?interest:undefined,now)) return answer("关注已变化，请重新查看。");
    const after=(await store.follows(user,now,true)).find(f=>before ? f.id===before.id : f.text===interest.text);
    await save({undo:{before,after}});
    if (cmd.op==="remove") return answer("已取消关注「"+before!.text+"」。可回复撤销。");
    const verb=cmd.op==="pause"?"已暂停":cmd.op==="resume"?"已恢复":cmd.op==="edit"?"已调整":"已关注";
    return answer(verb+"「"+describe(after!)+"」。可回复撤销。");
  });
}
