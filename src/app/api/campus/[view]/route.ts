import type { CookieJar } from "tough-cookie";
import { schoolAccount } from "@/lib/auth/school";
import { siteAccess, siteUnauthorized } from "@/lib/site/http";
import { accountVersion } from "@/lib/auth/session";
import { affairs, affairsLogin, CampusError, SchoolConnection, teaching, teachingLogin } from "@/lib/campus/connection";
import { searchCourses } from "@/lib/campus/courses";
import { getProgram } from "@/lib/campus/program";
import { getAffairs } from "@/lib/campus/affairs";
import { getAffairsApps, getAffairsIcon, setAffairsFavorite } from "@/lib/campus/affairs-apps";
import { getStudentProfile, peekStudentProfile } from "@/lib/campus/profile";
import { getTimetable } from "@/lib/campus/timetable";
import { isOffCampus } from "@/lib/campus/network";

export const runtime = "nodejs";

const sessions = new WeakMap<CookieJar, Map<string, SchoolConnection>>();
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
    const connections = sessions.get(jar) ?? new Map<string, SchoolConnection>();
    sessions.set(jar, connections);
    const responseHeaders = view === "profile" ? { ...headers, "X-Account-Version": version } : headers;
    const refresh = req.headers.get("x-campus-refresh") === "1";
    if (view === "profile" && !refresh) {
      const existing = connections.get(teaching);
      const profile = existing && peekStudentProfile(existing);
      if (profile) return Response.json(profile, { headers: responseHeaders });
    }
    const webvpn = await isOffCampus();
    const active = connections.get(origin);
    const school = active?.webvpn === webvpn ? active : new SchoolConnection(
      jar, origin, origin === affairs ? affairsLogin : teachingLogin, fetch, webvpn,
    );
    connections.set(origin, school);
    const checkSession = async () => {
      if (await session.schoolSession() !== jar || connections.get(origin) !== school ||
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
          connections.get(origin) === school && access.active()) {
        connections.delete(origin);
        if (view === "profile") session.setProfile(jar, undefined);
      }
      throw cause;
    });
    await checkSession();
    if ("studentNumber" in data) session.setProfile(jar, data);
    if ("bytes" in data) {
      return new Response(data.bytes, { headers: { ...headers, "Content-Type": data.type, "X-Content-Type-Options": "nosniff" } });
    }
    return Response.json(data, { headers: responseHeaders });
  } catch (cause) {
    if (!access.active()) return siteUnauthorized();
    if (cause instanceof CampusError) return error(cause.message, cause.status);
    if (cause instanceof SyntaxError) return error("学校服务返回的格式异常，请重新加载。", 502);
    if (cause instanceof Error && cause.name === "TimeoutError") return error("学校服务响应超时，请稍后重试。", 504);
    return error("暂时无法读取学校数据。", 502);
  }
}

export { handle as GET, handle as PATCH };
