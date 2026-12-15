import { siteAccess } from "@/lib/site/http";
import { pushStore } from "@/lib/agent/proactive/store";
import { allRules, dashboard, setRule } from "@/lib/agent/proactive/metrics";
import { analyzeNotices } from "@/lib/notices/sync";

async function handle(req:Request) {
  const access=siteAccess(req);
  if (access instanceof Response) return access;
  const headers={"Cache-Control":"private, no-store"};
  if (!access.user.admin) return Response.json({error:"仅管理员可查看。"},{status:403,headers});
  const store=pushStore();
  const params=new URL(req.url).searchParams;
  const days=Number(params.get("days")??30);
  const rule=params.get("rule")??"";
  const invalid=()=>Response.json({error:"请核对规则和统计时间范围。"},{status:400,headers});
  if (![7,30,90].includes(days) || (rule && !allRules.includes(rule))) return invalid();
  if (req.method==="POST") {
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const body=await req.json().catch(()=>null);
    if (!body || !access.active()) return invalid();
    if (body.action==="review" && Number.isSafeInteger(body.id) && ["准确","误判"].includes(body.review)) {
      if (!store.db.prepare("UPDATE evaluations SET review=? WHERE rowid=?").run(body.review,body.id).changes) return invalid();
    } else if (body.action==="mode" && typeof body.enabled==="boolean") {
      if (!store.transaction(()=>setRule(store,body.rule,body.enabled,Date.now()))) return invalid();
      void analyzeNotices();
    } else return invalid();
  }
  return Response.json(dashboard(store,rule,days,Date.now()),{headers});
}

export {handle as GET,handle as POST};
