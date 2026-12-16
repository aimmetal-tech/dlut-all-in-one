import { permitted } from "../auth/http.ts";
import { hasInvite, inviteRequired } from "./credentials.ts";
import { lifetime, SiteError, siteStore, type SiteStore } from "./store.ts";

// 浏览器按主机共享 Cookie，本地开发端口和 SSH 转发端口需要独立的登录状态。
export function siteCookie(host: string) {
  return "dlut-site-" + (host.split(":")[1] || "80");
}
const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });

export function siteUnauthorized() {
  return Response.json({ error: "请先登录工具箱。" }, {
    status: 401, headers: { ...headers, "X-Site-Session": "expired" },
  });
}

function cookieValue(req: Request) {
  const host = req.headers.get("host");
  if (!host) return;
  const prefix = siteCookie(host) + "=";
  return req.headers.get("cookie")?.split(";").map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length);
}

export async function siteAccess(req: Request, store = siteStore()) {
  const token = cookieValue(req);
  if (!token) return siteUnauthorized();
  if (!permitted(req)) return error("仅允许本站访问。", 403);
  const user = await store.user(token);
  const expected = req.headers.get("X-Site-User");
  if (!user || (expected && expected !== user.id)) return siteUnauthorized();
  return { user, active: async () => (await store.user(token))?.id === user.id };
}

function setSession(req: Request, token: string, status = 200) {
  const cookie = `${siteCookie(req.headers.get("host")!)}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? lifetime : 0}`;
  return Response.json({ ok: true }, { status, headers: { ...headers, "Set-Cookie": cookie } });
}

async function input(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    throw new SiteError("请求格式错误。", 415);
  }
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SiteError("请检查输入内容。");
  return body as Record<string, unknown>;
}

export async function handleSite(req: Request, action: string, store: SiteStore = siteStore()) {
  if (!permitted(req)) return error("仅允许本站访问。", 403);
  try {
    const { method } = req;
    if (method === "POST" && (action === "login" || action === "register")) {
      if (await store.user(cookieValue(req))) return error("请先退出当前工具箱账号。", 409);
      const { username, password, invite } = await input(req);
      if (typeof username !== "string" || typeof password !== "string") throw new SiteError("请输入用户名和密码。");
      if (action === "login") return setSession(req, await store.login(username.trim(), password));
      if (!hasInvite(invite)) throw new SiteError(inviteRequired);
      return setSession(req, await store.register(username.trim(), password, invite.trim()), 201);
    }
    const access = await siteAccess(req, store);
    if (access instanceof Response) return access;
    if (action === "session" && method === "DELETE") {
      await store.logout(cookieValue(req)!);
      return setSession(req, "");
    }
    if (action === "session" && method === "GET") return Response.json(access.user, { headers });
    if (action === "invites") {
      if (!access.user.admin) return error("仅管理员可以管理邀请码。", 403);
      let code: string | undefined;
      if (method === "POST") code = await store.issue(access.user.id);
      if (method === "DELETE") {
        const { id } = await input(req);
        if (typeof id !== "string") throw new SiteError("请选择邀请码。");
        if (!await access.active()) return siteUnauthorized();
        await store.revoke(id);
      }
      return Response.json({ code, invites: await store.invites() }, { headers });
    }
    return error("无效的账号操作。", 404);
  } catch (cause) {
    if (cause instanceof SiteError) return error(cause.message, cause.status);
    return error("工具箱账号服务暂时不可用。", 500);
  }
}
