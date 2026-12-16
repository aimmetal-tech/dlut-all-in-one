import { AuthError, AuthUnavailable } from "./errors.ts";
import type { LocalSession } from "./session.ts";
import type { AuthAction } from "./types.ts";

const noStore = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" };

export function localHost(req: Request) {
  const host = req.headers.get("host");
  return host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? host : null;
}

export function permitted(req: Request) {
  const host = localHost(req);
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (!host) return false;
  if (site && site !== "same-origin") return false;
  if (origin) return origin === `http://${host}`;
  return req.method === "GET" && site === "same-origin";
}

function validAction(data: unknown): data is AuthAction {
  if (!data || typeof data !== "object" || !("action" in data)) return false;
  switch (data.action) {
    case "start":
    case "cancel":
      return true;
    case "restore":
      return "version" in data && typeof data.version === "string" && !!data.version;
    case "credentials":
      return "username" in data && typeof data.username === "string" && !!data.username.trim()
        && "password" in data && typeof data.password === "string" && data.password.length > 0
        && (!("code" in data) || typeof data.code === "string")
        && (!("method" in data) || data.method === "web" || data.method === "whistle");
    case "captcha":
      return "code" in data && typeof data.code === "string" && !!data.code.trim();
    case "sendSMS":
    case "sms":
      return "code" in data && typeof data.code === "string" && !!data.code.trim();
    case "device":
      return "trust" in data && typeof data.trust === "boolean";
    default:
      return false;
  }
}

type AccessCheck = () => Response | undefined | Promise<Response | undefined>;

export function createAuthHandler(session: LocalSession) {
  let sequence = 0;
  let recovery: { through: number; version: string; response: Response } | undefined;

  async function run(req: Request, image: boolean, order: number, check?: AccessCheck) {
    let restoring: Extract<AuthAction, { action: "restore" }> | undefined;
    const json = async (code: number, error?: string | AuthError) => {
      const headers = new Headers(noStore);
      if (error instanceof AuthError) headers.set("X-Auth-Reason", error.reason);
      if (session.version) headers.set("X-Account-Version", session.version);
      const profile = req.method === "GET" && !image ? session.currentProfile : undefined;
      const feedback = error instanceof AuthError ? error.feedback(!!session.version) : error ? { error } : {};
      const response = Response.json({ ...session.status(), profile, ...feedback }, { status: code, headers });
      // 已排队的同版本请求复用结果，包括断网和认证失败，避免批量重试。
      if (restoring && order < sequence && !await check?.()) {
        recovery = { through: sequence, version: restoring.version, response: response.clone() };
      }
      return response;
    };
    try {
      if (req.method === "DELETE") {
        recovery = undefined;
        await session.clear();
        return json(200);
      }
      const active = async () => !await check?.();
      await session.restore(req.method === "GET" && !image ? active : undefined);
      if (image) {
        const data = await session.captcha();
        const contentType = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
          ? "image/jpeg"
          : data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
            ? "image/png"
            : "image/jpeg";
        return new Response(data, { headers: { ...noStore, "Content-Type": contentType } });
      }
      if (req.method === "POST") {
        if (!req.headers.get("content-type")?.startsWith("application/json")) {
          return json(415, "请求格式错误。");
        }
        const input: unknown = await req.json().catch(() => null);
        if (!validAction(input)) return json(400, "请检查登录信息是否完整。");
        const denied = await check?.();
        if (denied) return denied;
        if (input.action === "restore") {
          if (recovery && order <= recovery.through && recovery.version === input.version) return recovery.response.clone();
          restoring = input;
        }
        recovery = undefined;
        await session.submit(input, active);
      }
      return json(200);
    } catch (error) {
      if (error instanceof AuthError) return json(error instanceof AuthUnavailable ? 502 : 400, error);
      if (error instanceof SyntaxError) return json(500, new AuthError("damaged"));
      if (error instanceof Error && "code" in error && "syscall" in error) {
        return json(500, "暂时无法读写登录信息，请稍后重试。");
      }
      if (error instanceof Error && error.name === "TimeoutError") return json(502, "连接学校认证服务超时，请重试。");
      return json(502, "无法连接学校认证服务，请稍后重试。");
    }
  }

  return function handleAuth(req: Request, image = false, check?: AccessCheck) {
    if (!permitted(req)) return new Response(null, { status: 403, headers: noStore });
    // 排队期间可能已退出工具箱，取出请求时复核，避免旧请求修改学校会话。
    const order = ++sequence;
    return session.runExclusive(async () => await check?.() ?? run(req, image, order, check))
      .then(async response => await check?.() ?? response);
  };
}
