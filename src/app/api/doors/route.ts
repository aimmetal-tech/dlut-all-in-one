import { schoolAccount } from "@/lib/auth/school";
import type { LocalSession } from "@/lib/auth/session";
import { siteAccess, siteUnauthorized } from "@/lib/site/http";
import { createDoorHandler } from "@/lib/doors/handler";
import { withDoorPanel } from "@/lib/doors/platform";

export const runtime = "nodejs";

const handlers = new WeakMap<LocalSession, ReturnType<typeof createDoorHandler>>();

async function handle(req: Request) {
  const access = await siteAccess(req);
  if (access instanceof Response) return access;
  const { session } = schoolAccount(access.user.id);
  // 每个工具箱用户共享设备引用，站点登录有效性由发起此次请求的浏览器决定。
  const run = handlers.get(session) ?? createDoorHandler(active => session.schoolSession(active), withDoorPanel);
  handlers.set(session, run);
  const result = await run(req, access.active);
  return await access.active() ? result : siteUnauthorized();
}

export { handle as GET, handle as POST, handle as PATCH };
