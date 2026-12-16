import { academicCalendar } from "../calendar.ts";
import type { Model } from "../model.ts";
import { beijing, validUntil } from "./dates.ts";
import { string, strings, structured } from "./facts.ts";
import { dispose } from "./ledger.ts";
import { defaults, validPolicy, type Follow, type Interest } from "./match.ts";
import type { PushStore } from "./store.ts";

export function duration(item: Pick<Follow,"once"|"until">) {
  return [item.once && "仅下一件",item.until && "截至 "+item.until].filter(Boolean).join("，") || "持续关注";
}

type Command = {
  op:"add"|"edit"|"pause"|"resume"|"remove"|"attend"|"query"|"ask"|"none";
  target:number; confidence:"high"|"low"; clarification:string;
  interest:Interest;
};
type Pending = {ask?:string; undo?:{before?:Follow; after?:Follow}; command?:Command; id?:string; revision?:number};
const intent=/关注|订阅|提醒|记得|通知我|告诉我|帮我盯|帮我留意|留意一下|跟踪|盯一下|推送|取关|已(?:经)?报(?:了)?名|报名成功|会参加|确定参加|暂停|恢复|不再发|别再发|提前.{1,8}(?:小时|天)/;
const control=/^(确认|确定|确认关注|确认取消|取消|算了|撤销|撤销上一步)$/;
const listing=/^(?:查看|查询|列出)?(?:我的?)?(?:关注|订阅)(?:列表|了什么|了哪些|有哪些|项)?$/;

function describe(f:Follow) {
  return [f.text,...f.include.map(s=>"包含"+s),...f.exclude.map(s=>"排除"+s),duration(f),
    f.qq ? f.digests.join("、")+" 汇总" : "仅站内",
    f.qq && f.hours.length && "提前 "+f.hours.join("、")+" 小时",f.urgent && "紧急时可在夜间提醒",
    f.status==="paused"&&"已暂停"].filter(Boolean).join(" · ");
}

export async function manageFollow(storage:PushStore|(()=>PushStore),user:string,channel:"web"|"qq",
  question:string,model:Model,token:string,active:()=>boolean|Promise<boolean>,now=Date.now()) {
  const q=question.trim().replace(/[。！!？?]$/,"");
  const store=typeof storage==="function"?storage():storage;
  const {db}=store;
  const previous=async ()=>await db.get(`SELECT response FROM commands WHERE "user"=$1 AND token=$2`, user, token);
  const existing=await previous();
  if (existing) return String(existing.response);
  const pendingRow=await db.get(`SELECT * FROM proposals WHERE "user"=$1 AND channel=$2 AND expires>$3`, user, channel, now);
  const pending:Pending=pendingRow ? JSON.parse(String(pendingRow.change)) : {};
  const items=(await store.follows(user,now,true)).filter(f=>f.status!=="finished");
  const list=()=>items.map((f,i)=>(i+1)+". "+describe(f)).join("\n") || "暂无关注事项。";
  const confirm=control.test(q);
  if (listing.test(q)) return list();
  if (!confirm && !intent.test(q) && !pending.ask) return;
  if (!confirm && !pending.ask && /不会参加|未报名|没有报名|还没报名|是否已报名|已报名吗/.test(q)) return;
  if (!confirm && !pending.ask && /(?:怎么|如何|可以吗|什么是|能不能).*(?:关注|订阅|提醒)|(?:报名了吗|参加吗|会参加吗|提醒过吗)$/.test(q)) return;
  const agenda=await db.all(`SELECT m.id,m.version,(m.facts::jsonb->>'topic') topic FROM impacts i
    JOIN matters m ON m.id=i.matter WHERE i."user"=$1 AND i.state='open' AND m.state='open'
    ORDER BY i.created DESC LIMIT 30`, user);
  let cmd:Command|undefined;
  if (!confirm) {
    try {
      cmd=await structured<Command>(model,`识别用户主动助手指令。普通询问、假设、询问操作方法一律 none。用户明确要求关注才 add，
修改已有规则 edit，暂停 pause，恢复 resume，取消 remove，查询列表 query。明确本人已报名或会参加才 attend。
target 是现有关注序号（attend 用日程序号），新增为 0，不唯一就 ask 并在 clarification 追问缺项。
interest 为完整更新后的规则，编辑时保留用户没有更改的字段。text 只写主题，include/exclude 分别为包含/排除条件。
下次表示仅跟一件。until 为有效期末日 YYYY-MM-DD 或空，本学期/下学期用校历，未知时追问。
digests 是 HH:mm 字符串数组，默认 09:00 和 18:00，hours 是截止前小时数数组，默认 [24]。
qq 默认 true。仅本人明确开启夜间紧急例外才允许 urgent=true。全部条件明确且无冲突可 high，否则 low。`,
        {question:q,clarifying:pending.ask,calendar:academicCalendar(new Date(now)).prompt,
          interests:items.map(describe),agenda:agenda.map(a=>a.topic)},"concern_intent",{
          op:string,target:{type:"integer"},confidence:string,clarification:string,
          interest:{type:"object",properties:{text:string,include:strings,exclude:strings,once:{type:"boolean"},
            until:string,digests:strings,hours:{type:"array",items:{type:"integer"}},urgent:{type:"boolean"},qq:{type:"boolean"}},
            required:["text","include","exclude","once","until","digests","hours","urgent","qq"]},
        });
    } catch {
      return "暂时无法识别关注要求，未修改任何记录。";
    }
    if (!await active()) return;
    if (cmd.op==="none") return;
    if (typeof cmd.clarification!=="string" || !Number.isSafeInteger(cmd.target)) return "未能核对关注要求，请重新说明。";
    if (cmd.op==="query") return list();
  }
  return await store.transaction(async ()=>{
    await db.run("SELECT pg_advisory_xact_lock(hashtext($1))",user);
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
      interest.instant=/即时|立刻|马上|一出|第一时间|立即/.test(q) || (before?.instant && !/改为汇总|取消即时/.test(q));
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
