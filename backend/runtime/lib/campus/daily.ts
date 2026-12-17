import { createHash } from "node:crypto";
import { isWhistleExpired } from "../auth/errors.ts";
import { schoolAccount } from "../auth/school.ts";
import { accountVersion } from "../auth/session.ts";
import { getAffairsApps } from "./affairs-apps.ts";
import { campusAccess } from "./access.ts";
import { affairs, CampusError, type SchoolConnection } from "./connection.ts";

const daily = new Set(["离返校报备", "本科生_请假申请", "本科生_销假申请", "本科生_续假申请"]);
const allowedHeaders = new Set(["jsbh", "loginUserId", "loginUserOrgId", "gatewayAppId"]);

type Input = {
  action?: unknown;
  method?: unknown;
  path?: unknown;
  query?: unknown;
  body?: unknown;
  headers?: unknown;
};

type Identity = {
  userId: string;
  xsid: string;
  role: string;
  phone: string;
};

const identities = new WeakMap<SchoolConnection, Promise<Identity>>();

function rcglCsrf(now = Date.now()) {
  const token = createHash("md5").update(`timestamp=${now},key=lianyi2019`).digest("hex");
  return `csrfTimestamp=${now}&csrfToken=${token}`;
}

async function resolveIdentity(school: SchoolConnection): Promise<Identity> {
  const { response } = await school.get("/api/zhxg-fwgl/openapi/roles", true);
  const roles = await response.json();
  if ([401, 403].includes(roles?.code)) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
  if (roles?.code !== 200 || !Array.isArray(roles.data)) throw new CampusError("无法读取智慧学工角色。");
  const student = roles.data.find((r: { LABEL?: string; VALUE?: string }) => r.LABEL === "学生");
  if (typeof student?.VALUE !== "string" || !student.VALUE) {
    throw new CampusError("当前账号没有智慧学工学生角色。", 403);
  }
  const role = student.VALUE;
  const user = await school.postAffairs({ role });
  if (typeof user?.userId !== "string" || !user.userId) {
    throw new CampusError("无法获取学生身份，请重新登录。", 401);
  }
  const userId = user.userId;
  // 子应用路径在同一域下，必要时同步建立子应用角色态，兼顾校内与 WebVPN。
  for (const prefix of ["/rcgl", "/xglckz"] as const) {
    await school.postAffairs({ role, prefix }).catch(() => undefined);
  }
  let xsid = "";
  let phone = "";
  const info = await school.requestAffairs(
    "GET",
    `/api/zhxg-fwgl/openapi/getUserInfo?userId=${encodeURIComponent(userId)}`,
    undefined,
    { jsbh: role },
  ).catch(() => null);
  if (info && typeof info === "object" && typeof info.userPkid === "string") xsid = info.userPkid;
  if (!xsid) {
    const stu = await school.requestAffairs(
      "GET",
      `/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/getStudentInfo?${rcglCsrf()}`,
      undefined,
      { jsbh: role },
    ).catch(() => null);
    if (stu && typeof stu === "object") {
      if (typeof stu.xsid === "string") xsid = stu.xsid;
      if (typeof stu.lxdh === "string") phone = stu.lxdh;
    }
  }
  return { userId, xsid, role, phone };
}

function getIdentity(school: SchoolConnection) {
  let pending = identities.get(school);
  if (!pending) {
    pending = resolveIdentity(school).catch(error => {
      identities.delete(school);
      throw error;
    });
    identities.set(school, pending);
  }
  return pending;
}

function safeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (allowedHeaders.has(k) && typeof v === "string" && v && !/[\r\n]/.test(v)) result[k] = v;
  }
  return result;
}

// Python 智能助手的日常服务通道。只回传结构化结果，学校 Cookie 与票据不出本进程。
export async function affairsDaily(userId: string, input: Input, active: () => Promise<boolean>) {
  const { session } = schoolAccount(userId);
  const required = { ok: false, reason: "required" };
  try {
    const jar = await session.schoolSession(active);
    if (!jar || !await active()) return required;
    const campus = campusAccess(jar, affairs);
    if (input.action === "invalidate") {
      const current = campus.current();
      if (current) {
        identities.delete(current);
        campus.invalidate(current);
      }
      return { ok: true };
    }
    const school = await campus.connect();
    try {
      if (input.action === "check") {
        const identity = await getIdentity(school);
        if (!await active() || await session.schoolSession() !== jar) return required;
        return {
          ok: true,
          version: accountVersion(jar),
          webvpn: school.webvpn,
          userId: identity.userId,
          xsid: identity.xsid,
          role: identity.role,
          phone: identity.phone,
        };
      }
      if (input.action === "catalog") {
        const { groups } = await getAffairsApps(school);
        const apps = groups.flatMap(g => g.apps).filter(a => daily.has(a.name))
          .map(({ id, name, window, hot }) => ({ id, name, window, hot }));
        return { ok: true, webvpn: school.webvpn, apps };
      }
      if (input.action === "request" && (input.method === "GET" || input.method === "POST") &&
          typeof input.path === "string") {
        const identity = await getIdentity(school);
        const query = input.query && typeof input.query === "object"
          ? new URLSearchParams(Object.entries(input.query).flatMap(([k, v]) =>
            v === null || v === undefined || typeof v === "object" ? [] : [[k, String(v)]])) : undefined;
        const path = query?.size ? input.path + (input.path.includes("?") ? "&" : "?") + query : input.path;
        const headers: Record<string, string> = { ...safeHeaders(input.headers) };
        if ((path.startsWith("/api/") || path.startsWith("/rcgl/api/")) && !headers.jsbh) {
          headers.jsbh = identity.role;
        }
        if (path.startsWith("/xglckz/bpm/") || path.startsWith("/xglckz/api/sm-bpm-expansion/flowSet/getNodeInfoByLcid")) {
          headers.loginUserId ??= identity.userId;
          headers.loginUserOrgId ??= "-1";
        }
        const data = await school.requestAffairs(input.method, path, input.body, headers);
        if (!await active() || await session.schoolSession() !== jar) return required;
        return { ok: true, webvpn: school.webvpn, data };
      }
      return { ok: false, reason: "invalid", message: "无效的日常服务请求。" };
    } catch (cause) {
      if (cause instanceof CampusError && cause.status === 401 && campus.current() === school) {
        identities.delete(school);
        campus.invalidate(school);
      }
      throw cause;
    }
  } catch (cause) {
    if (isWhistleExpired(cause) || (cause instanceof CampusError && cause.status === 401)) {
      return { ok: false, reason: "expired" };
    }
    if (cause instanceof CampusError) return { ok: false, reason: "upstream", message: cause.message };
    if (cause instanceof Error && cause.name === "TimeoutError") {
      return { ok: false, reason: "upstream", message: "智慧学工响应超时，请稍后重试。" };
    }
    return { ok: false, reason: "upstream", message: "暂时无法连接智慧学工。" };
  }
}
