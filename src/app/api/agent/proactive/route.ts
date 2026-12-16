import { siteAccess } from "@/lib/site/http";
import { pushStore } from "@/lib/agent/proactive/store";
import { beijing, validUntil } from "@/lib/agent/proactive/dates";
import { learning, recordSignal, respondSuggestion, setLearning, suggestions } from "@/lib/agent/proactive/learning";
import { validSchool } from "@/lib/agent/proactive/impact";
import { defaults, validPolicy } from "@/lib/agent/proactive/match";
import { dispose } from "@/lib/agent/proactive/ledger";
import { inbox } from "@/lib/agent/proactive/inbox";
import { analyzeNotices } from "@/lib/notices/sync";
import { qqConfigured, validQQ } from "@/lib/agent/proactive/qq";

async function handle(req: Request) {
  const access = await siteAccess(req);
  if (access instanceof Response) return access;
  const user = access.user.id;
  const headers = { "Cache-Control":"private, no-store" };
  const invalid = (error = "请检查输入内容。") => Response.json({error},{headers,status:400});
  const store = pushStore();
  const now = Date.now();
  if (req.method==="GET" && new URL(req.url).searchParams.get("unread")==="1") {
    const count=await store.db.get(`SELECT count(*) AS unread FROM impacts i JOIN matters m
      ON m.id=i.matter AND m.version=i.version WHERE i."user"=$1 AND i.state='open'
      AND m.state='open' AND (m.ends IS NULL OR m.ends>$2)
      AND ((i.seen IS NULL AND i.snooze IS NULL) OR i.snooze<=$2)`,user,now);
    return Response.json(count,{headers});
  }
  if (req.method === "POST") {
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const body = await req.json().catch(() => null);
    if (!body || !await access.active()) return invalid();
    const { action, qq, enabled, level, major, preferences, id, text, once, until } = body;
    switch (action) {
      case "bind": {
        if (!qqConfigured()) return invalid("QQ 机器人未配置。");
        if (!validQQ(qq)) return invalid("请输入 5 至 12 位数字的 QQ 号，首位不能为 0。");
        const result = await store.bind(user,qq,now);
        if (result === "no-bot") return invalid("尚无 QQ 机器人接入，请稍后刷新。");
        if (result === "already-bound") return invalid("当前账号已绑定 QQ，请先解绑。");
        if (result === "occupied") return invalid("该 QQ 号已被其他账号绑定。");
        break;
      }
      case "unlink":
        await store.unlink(user);
        break;
      case "enabled":
        if (typeof enabled !== "boolean") return invalid();
        await store.db.run(`UPDATE bindings SET enabled=$1,since=$2 WHERE "user"=$3`, +enabled, now, user);
        if (!enabled) await store.cancel(user,"推送已暂停");
        break;
      case "search":
        if (typeof body.topic!=="string" || body.topic.length>40) return invalid();
        await recordSignal(store,user,body.topic,"搜索",now);
        return new Response(null,{status:204,headers});
      case "learning":
        if (typeof enabled!=="boolean") return invalid();
        await store.transaction(async ()=>await setLearning(store,user,enabled));
        break;
      case "suggestion":
        if (typeof body.topic!=="string" || typeof body.accept!=="boolean" ||
          !await store.transaction(async ()=>await respondSuggestion(store,user,body.topic,body.accept,now))) return invalid("建议已变化，请刷新。");
        break;
      case "school":
        if (typeof enabled!=="boolean") return invalid();
        await store.consent(user,enabled);
        break;
      case "clear":
        if (body.confirm!==true) return invalid();
        await store.clearAssistant(user);
        break;
      case "preferences":
        if (![level,major,preferences,body.campus??""].every(s => typeof s === "string" && s.length <= 200)) return invalid();
        await store.preferences(user,{level:level.trim(),major:major.trim(),preferences:preferences.trim(),campus:body.campus?.trim()});
        break;
      case "pause":
        if (typeof id!=="string" || typeof enabled!=="boolean" || !await store.pause(user,id,!enabled)) return invalid();
        break;
      case "outcome":
        if (typeof id!=="string" || !Number.isSafeInteger(body.version) || typeof body.target!=="string" ||
          !await store.transaction(async ()=>await dispose(store,user,id,body.version,body.operation,body.target,now))) {
          return invalid("事项已变化或提醒时间无效，请刷新后重试。");
        }
        break;
      case "unmute":
        if (typeof id!=="string") return invalid();
        await store.db.run(`DELETE FROM muted WHERE "user"=$1 AND category=$2`, user, id);
        break;
      case "follow":
      case "remove":
        if (typeof id !== "string" || (action === "remove" ? !id : typeof text !== "string" || text.trim().length < 2 ||
          text.length > 200 || typeof once !== "boolean" || typeof until !== "string" || !validUntil(until,beijing(now)))) return invalid();
        const policy={...defaults,...body.policy};
        if (!validPolicy(policy)) return invalid("请检查汇总时段、提醒小时数和关注条件。");
        if (!await store.transaction(async () => await store.change(user,id,action === "follow" ? {...policy,text:text.trim(),once,until} : undefined))) {
          return invalid("关注列表已变化，请刷新。");
        }
        break;
      default: return invalid();
    }
    if (action!=="outcome" || body.operation!=="已读") void analyzeNotices();
  }
  const binding = await store.binding(user);
  const profile=await store.profile(user);
  const {level,major,preferences,year,campus,synced,updated,term}=profile;
  const bot = binding?.bot ?? await store.latestBot();
  return Response.json({ configured:qqConfigured(), qq:binding?.qq, bot, enabled:!!binding?.enabled,
    now,learning:await learning(store,user),suggestions:await suggestions(store,user,now),
    level,major,preferences,year,campus,synced,updated,fresh:validSchool(profile,now),
    term:term && {start:term.start,end:term.end,semester:term.semester,courses:term.courses.map(c=>c.name)},today:beijing(now), follows: await store.follows(user,now,true),
    ...(new URL(req.url).searchParams.has("inbox") ? await inbox(store,user,now) : {}) }, { headers });
}

export { handle as GET, handle as POST };
