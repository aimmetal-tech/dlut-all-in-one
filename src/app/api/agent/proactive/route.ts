import { siteAccess } from "@/lib/site/http";
import { pushStore } from "@/lib/agent/proactive/store";
import { beijing } from "@/lib/agent/proactive/match";
import { validUntil } from "@/lib/agent/proactive/follow";
import { qqConfigured, validQQ } from "@/lib/agent/proactive/qq";

async function handle(req: Request) {
  const access = siteAccess(req);
  if (access instanceof Response) return access;
  const user = access.user.id;
  const headers = { "Cache-Control":"private, no-store" };
  const invalid = (error = "请检查输入内容。") => Response.json({error},{headers,status:400});
  const store = pushStore();
  const now = Date.now();
  if (req.method === "POST") {
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const body = await req.json().catch(() => null);
    if (!body || !access.active()) return invalid();
    const { action, qq, enabled, level, major, preferences, id, text, once, until } = body;
    switch (action) {
      case "bind": {
        if (!qqConfigured()) return invalid("QQ 机器人未配置。");
        if (!validQQ(qq)) return invalid("请输入 5 至 12 位数字的 QQ 号，首位不能为 0。");
        const result = store.bind(user,qq,now);
        if (result === "no-bot") return invalid("尚无 QQ 机器人接入，请稍后刷新。");
        if (result === "already-bound") return invalid("当前账号已绑定 QQ，请先解绑。");
        if (result === "occupied") return invalid("该 QQ 号已被其他账号绑定。");
        break;
      }
      case "unlink":
        store.unlink(user);
        break;
      case "enabled":
        if (typeof enabled !== "boolean") return invalid();
        store.db.prepare("UPDATE bindings SET enabled=?,since=? WHERE user=?").run(+enabled,now,user);
        if (!enabled) store.db.prepare("DELETE FROM queue WHERE user=? AND state='ready'").run(user);
        break;
      case "preferences":
        if (![level,major,preferences].every(s => typeof s === "string" && s.length <= 200)) return invalid();
        store.preferences(user,{level:level.trim(),major:major.trim(),preferences:preferences.trim()});
        break;
      case "follow":
      case "remove":
        if (typeof id !== "string" || (action === "remove" ? !id : typeof text !== "string" || text.trim().length < 2 ||
          text.length > 200 || typeof once !== "boolean" || typeof until !== "string" || !validUntil(until,beijing(now)))) return invalid();
        if (!store.transaction(() => store.change(user,id,action === "follow" ? {text:text.trim(),once,until} : undefined))) {
          return invalid("关注列表已变化，请刷新。");
        }
        break;
      default: return invalid();
    }
  }
  const binding = store.binding(user);
  const { level, major, preferences, year } = store.profile(user);
  const bot = binding?.bot ?? store.latestBot();
  return Response.json({ configured:qqConfigured(), qq:binding?.qq, bot, enabled:!!binding?.enabled,
    level,major,preferences,year,today:beijing(now), follows: store.follows(user) }, { headers });
}

export { handle as GET, handle as POST };
