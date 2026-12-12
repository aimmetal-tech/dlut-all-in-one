import { homedir } from "node:os";
import { join } from "node:path";
import { AuthError } from "./cas.ts";
import { LocalSession } from "./session.ts";
import type { AuthAction } from "./types.ts";

const noStore = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" };

export function permitted(req: Request) {
  const host = req.headers.get("host");
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (!host || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return false;
  if (site && site !== "same-origin") return false;
  if (origin) return origin === `http://${host}`;
  return req.method === "GET" && site === "same-origin";
}

function validAction(data: unknown): data is AuthAction {
  if (!data || typeof data !== "object" || !("action" in data)) return false;
  switch (data.action) {
    case "start":
      return true;
    case "credentials":
      return "username" in data && typeof data.username === "string" && !!data.username.trim()
        && "password" in data && typeof data.password === "string" && data.password.length > 0;
    case "sendSMS":
    case "sms":
      return "code" in data && typeof data.code === "string" && !!data.code.trim();
    case "device":
      return "trust" in data && typeof data.trust === "boolean";
    default:
      return false;
  }
}

export function createAuthHandler(session: LocalSession) {
  let queue = Promise.resolve();

  async function run(req: Request, image: boolean) {
    const json = (code: number, error?: string) => {
      const headers = new Headers(noStore);
      if (session.version) headers.set("X-Account-Version", session.version);
      return Response.json({ ...session.status(), error }, { status: code, headers });
    };
    try {
      if (req.method === "DELETE") {
        await session.clear();
        return json(200);
      }
      await session.restore();
      if (image) {
        const data = await session.captcha();
        return new Response(data, { headers: { ...noStore, "Content-Type": "image/jpeg" } });
      }
      if (req.method === "POST") {
        if (!req.headers.get("content-type")?.startsWith("application/json")) {
          return json(415, "请求格式错误。");
        }
        const input: unknown = await req.json().catch(() => null);
        if (!validAction(input)) return json(400, "请检查登录信息是否完整。");
        await session.submit(input);
      }
      return json(200);
    } catch (error) {
      if (error instanceof AuthError) return json(400, error.message);
      if (error instanceof SyntaxError) return json(500, "本机会话记录损坏，请清除后重新登录。");
      if (error instanceof Error && "code" in error && "syscall" in error) {
        return json(500, "无法读写本机会话，请检查用户目录权限。");
      }
      return json(502, "无法连接学校认证服务，请稍后重试。");
    }
  }

  return function handleAuth(req: Request, image = false) {
    if (!permitted(req)) return new Response(null, { status: 403, headers: noStore });
    // 同一个本机会话的表单和 Cookie 必须按请求顺序更新。
    const operation = queue.then(() => run(req, image));
    queue = operation.then(() => undefined, () => undefined);
    return operation;
  };
}

const store = process.env.LOCALAPPDATA || join(homedir(), ".local", "share");
const local = globalThis as typeof globalThis & {
  dlutSession?: LocalSession;
  dlutAuthHandler?: ReturnType<typeof createAuthHandler>;
};
export const localSession = local.dlutSession ??= new LocalSession(
  join(store, "DLUT-DevZone-AIO", "session.json"), fetch,
);
export const handleAuth = local.dlutAuthHandler ??= createAuthHandler(localSession);
