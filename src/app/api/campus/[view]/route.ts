import { schoolAccount } from "@/lib/auth/school";
import { isWhistleExpired, whistleExpired } from "@/lib/auth/errors";
import { siteAccess, siteUnauthorized } from "@/lib/site/http";
import { accountVersion } from "@/lib/auth/session";
import { campusAccess } from "@/lib/campus/access";
import { affairs, CampusError, teaching } from "@/lib/campus/connection";
import { searchCourses } from "@/lib/campus/courses";
import { getProgram } from "@/lib/campus/program";
import { getAffairs } from "@/lib/campus/affairs";
import { getAffairsApps, getAffairsIcon, setAffairsFavorite } from "@/lib/campus/affairs-apps";
import { getStudentProfile, peekStudentProfile } from "@/lib/campus/profile";
import { getTimetable } from "@/lib/campus/timetable";
import { pushStore } from "@/lib/agent/proactive/store";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };

async function handle(req: Request, { params }: { params: Promise<{ view: string }> }) {
  const access = siteAccess(req);
  if (access instanceof Response) return access;
  const { session } = schoolAccount(access.user.id);
  let version: string | undefined;
  const error = (message: string, status: number) => {
    const response = Response.json({ error: message }, { status, headers });
    if (req.method === "GET" && status === 401 && version && session.version === version) {
      response.headers.set("X-School-Recover", version);
    }
    return response;
  };
  const { view } = await params;
  const studentAffairs = ["affairs", "affairs-apps", "affairs-icon"].includes(view);
  if (!studentAffairs && !["courses", "course-table", "program", "profile"].includes(view)) return error("未知服务。", 404);
  const write = req.method === "PATCH";
  if (write && view !== "affairs-apps") return error("该服务仅支持查询。", 405);
  if (write && !req.headers.get("content-type")?.startsWith("application/json")) return error("请求格式错误。", 415);
  const origin = studentAffairs ? affairs : teaching;
  try {
    const jar = await session.schoolSession(write ? undefined : access.active);
    if (!access.active()) return siteUnauthorized();
    if (!jar) return error("请先使用大工统一身份认证登录。", 401);
    version = accountVersion(jar);
    const campus = campusAccess(jar, origin);
    const responseHeaders = view === "profile" ? { ...headers, "X-Account-Version": version } : headers;
    const refresh = req.headers.get("x-campus-refresh") === "1";
    const push = process.env.DLUT_QQ_TOKEN && view === "profile" ? pushStore() : undefined;
    const binding = push?.binding(access.user.id);
    const remember = (number: string) => {
      if (!push || !binding?.enabled || push.binding(access.user.id)?.version !== binding.version ||
          session.version !== version || !access.active()) return;
      const connection = campus.current();
      if (!connection) return;
      push.snapshot(access.user.id,number);
      void getTimetable(connection,new URLSearchParams(),refresh).then(table => {
        const current = push.binding(access.user.id);
        if (current?.enabled && current.version === binding.version && session.version === version &&
            campus.current() === connection && access.active()) push.snapshot(access.user.id,number,table);
      }).catch(() => console.warn("主动助手未能更新课程快照"));
    };
    if (view === "profile" && !refresh) {
      const existing = campus.current();
      const profile = existing && peekStudentProfile(existing);
      if (profile) {
        remember(profile.studentNumber);
        return Response.json(profile, { headers: responseHeaders });
      }
    }
    const school = await campus.connect();
    const checkSession = async () => {
      if (await session.schoolSession() !== jar || campus.current() !== school ||
          !access.active() || req.signal.aborted) {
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
    const data = await request.catch(cause => {
      if (cause instanceof CampusError && (cause.status === 401 || cause.status === 403) &&
          campus.current() === school && access.active()) {
        campus.invalidate(school);
        if (view === "profile") session.setProfile(jar, undefined);
      }
      throw cause;
    });
    await checkSession();
    if ("studentNumber" in data) {
      session.setProfile(jar, data);
      remember(data.studentNumber);
    }
    if ("bytes" in data) {
      return new Response(data.bytes, { headers: { ...headers, "Content-Type": data.type, "X-Content-Type-Options": "nosniff" } });
    }
    return Response.json(data, { headers: responseHeaders });
  } catch (cause) {
    if (!access.active()) return siteUnauthorized();
    if (isWhistleExpired(cause)) return error(whistleExpired.error, 401);
    if (cause instanceof CampusError) return error(cause.message, cause.status);
    if (cause instanceof SyntaxError) return error("学校服务返回的格式异常，请重新加载。", 502);
    if (cause instanceof Error && cause.name === "TimeoutError") return error("学校服务响应超时，请稍后重试。", 504);
    return error("暂时无法读取学校数据。", 502);
  }
}

export { handle as GET, handle as PATCH };
