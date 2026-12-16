import { schoolAccount } from "./lib/auth/school.ts";
import { isWhistleExpired, whistleExpired } from "./lib/auth/errors.ts";
import { siteAccess, siteUnauthorized } from "./lib/site/http.ts";
import { accountVersion } from "./lib/auth/session.ts";
import { campusAccess } from "./lib/campus/access.ts";
import { affairs, CampusError, teaching } from "./lib/campus/connection.ts";
import { searchCourses } from "./lib/campus/courses.ts";
import { getProgram } from "./lib/campus/program.ts";
import { getAffairs } from "./lib/campus/affairs.ts";
import { getAffairsApps, getAffairsIcon, setAffairsFavorite } from "./lib/campus/affairs-apps.ts";
import { getStudentProfile, peekStudentProfile } from "./lib/campus/profile.ts";
import { getTimetable } from "./lib/campus/timetable.ts";
import { analyzeNotices } from "./lib/notices/sync.ts";
import { pushStore } from "./lib/agent/proactive/store.ts";



const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };

export async function campus(req: Request, view: string) {
  const access = await siteAccess(req);
  if (access instanceof Response) return access;
  const userId = access.user.id;
  const { session } = schoolAccount(userId);
  let version: string | undefined;
  const error = (message: string, status: number) => {
    const response = Response.json({ error: message }, { status, headers });
    if (req.method === "GET" && status === 401 && version && session.version === version) {
      response.headers.set("X-School-Recover", version);
    }
    return response;
  };

  const studentAffairs = ["affairs", "affairs-apps", "affairs-icon"].includes(view);
  if (!studentAffairs && !["courses", "course-table", "program", "profile"].includes(view)) return error("未知服务。", 404);
  const write = req.method === "PATCH";
  if (write && view !== "affairs-apps") return error("该服务仅支持查询。", 405);
  if (write && !req.headers.get("content-type")?.startsWith("application/json")) return error("请求格式错误。", 415);
  const origin = studentAffairs ? affairs : teaching;
  try {
    const jar = await session.schoolSession(write ? undefined : access.active);
    if (!await access.active()) return siteUnauthorized();
    if (!jar) return error("请先使用大工统一身份认证登录。", 401);
    version = accountVersion(jar);
    const campus = campusAccess(jar, origin);
    const responseHeaders = view === "profile" ? { ...headers, "X-Account-Version": version } : headers;
    const refresh = req.headers.get("x-campus-refresh") === "1";
    const push = view==="profile" ? pushStore() : undefined;
    const remember = async (number:string) => {
      if (!push || session.status().relogin || !await access.active()) return;
      if (session.version!==version) return;
      if (await push.rememberYear(userId,number)) void analyzeNotices();
      const profileSettings=await push.profile(userId);
      if (!profileSettings.synced) return;
      const connection=campus.current();
      if (!connection || session.version!==version) return;
      try {
        const table=await getTimetable(connection,new URLSearchParams(),refresh);
        if (session.version!==version || campus.current()!==connection || !await access.active() ||
            (await push.profile(userId)).revision!==profileSettings.revision) return;
        if (await push.snapshot(access.user.id,number,table)) void analyzeNotices();
      } catch (cause) {
        if (session.version===version && cause instanceof CampusError && [401,403].includes(cause.status)) {
          await push.clearSchool(access.user.id);
        }
        if (req.headers.get("x-assistant-sync")==="1") throw cause;
        console.warn("主动助手未能更新课程快照");
      }
    }
    if (view === "profile" && !refresh) {
      const existing = campus.current();
      const profile = existing && peekStudentProfile(existing);
      if (profile) {
        await remember(profile.studentNumber);
        return Response.json(profile, { headers: responseHeaders });
      }
    }
    const school = await campus.connect();
    const checkSession = async () => {
      if (await session.schoolSession() !== jar || campus.current() !== school ||
          !await access.active() || req.signal.aborted) {
        throw new CampusError("本次登录已结束。", 401);
      }
    };
    const query = new URL(req.url).searchParams;
    const request = write ? setAffairsFavorite(school, await req.json().catch(() => null), checkSession)
      : view === "affairs-icon" ? getAffairsIcon(school, query.get("id"))
      : view === "affairs-apps" ? getAffairsApps(school, refresh)
      : view === "courses" ? searchCourses(school, query, refresh)
      : view === "course-table" ? getTimetable(school, query, refresh)
      : view === "profile" ? getStudentProfile(school, refresh)
      : view === "program" ? getProgram(school, refresh) : getAffairs(school, query, refresh);
    const data = await request.catch(async cause => {
      if (cause instanceof CampusError && (cause.status === 401 || cause.status === 403) &&
          campus.current() === school && await access.active()) {
        campus.invalidate(school);
        if (!studentAffairs) await pushStore().clearSchool(access.user.id);
        if (view === "profile") session.setProfile(jar, undefined);
      }
      throw cause;
    });
    await checkSession();
    if ("studentNumber" in data) {
      session.setProfile(jar, data);
      await remember(data.studentNumber);
    }
    if ("bytes" in data) {
      return new Response(data.bytes, { headers: { ...headers, "Content-Type": data.type, "X-Content-Type-Options": "nosniff" } });
    }
    return Response.json(data, { headers: responseHeaders });
  } catch (cause) {
    if (!await access.active()) return siteUnauthorized();
    if (isWhistleExpired(cause)) return error(whistleExpired.error, 401);
    if (cause instanceof CampusError) return error(cause.message, cause.status);
    if (cause instanceof SyntaxError) return error("学校服务返回的格式异常，请重新加载。", 502);
    if (cause instanceof Error && cause.name === "TimeoutError") return error("学校服务响应超时，请稍后重试。", 504);
    return error("暂时无法读取学校数据。", 502);
  }
}
