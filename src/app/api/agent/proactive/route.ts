import { siteAccess } from "@/lib/site/http";
import { pushStore } from "@/lib/agent/proactive/store";
import { beijing } from "@/lib/agent/proactive/match";
import { validUntil } from "@/lib/agent/proactive/follow";
import { qqConfigured } from "@/lib/agent/proactive/qq";

async function handle(req: Request) {
  const access = siteAccess(req);
  if (access instanceof Response) return access;
  const user = access.user.id;
  const headers = { "Cache-Control":"private, no-store" };
  const invalid = (error = "请检查输入内容。") => Response.json({error},{headers,status:400});
  const store = pushStore();
  const now = Date.now();
  let code: string | undefined;
  if (req.method === "POST") {
    if (!req.headers.get("content-type")?.startsWith("application/json")) return invalid();
    const body = await req.json().catch(() => null);
    if (!body || !access.active()) return invalid();
    const { action, qq, enabled, level, major, preferences, id, text, once, until } = body;
    switch (action) {
      case "issue":
        if (!qqConfigured() || store.binding(user)) return invalid("请检查机器人配置或已有绑定。");
        code = store.issue(user,now);
        break;
      case "confirm":
        if (!qqConfigured() || typeof qq !== "string" || !store.confirm(user,qq,now)) return invalid("绑定请求已过期或 QQ 已被绑定。");
        break;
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
  const pending = store.db.prepare("SELECT bot,qq,expires FROM codes WHERE user=? AND expires>?").get(user,now);
  const { level, major, preferences, year } = store.profile(user);
  const bot = binding?.bot ?? store.db.prepare("SELECT bot FROM robots ORDER BY seen DESC LIMIT 1").get()?.bot;
  return Response.json({ configured:qqConfigured(), code, pending, qq:binding?.qq, bot, enabled:!!binding?.enabled,
    level,major,preferences,year,today:beijing(now), follows: store.follows(user) }, { headers });
}

export { handle as GET, handle as POST };
