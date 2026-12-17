import { CookieJar } from "tough-cookie";
import { login, userAgent } from "../auth/cas.ts";
import { originalUrl, webVpnLogin, webVpnOrigin, webVpnUrl } from "./webvpn.ts";

export const teaching = "http://jxgl.dlut.edu.cn";
export const teachingLogin = "/student/ucas-sso/login";
export const affairs = "http://dutxg.dlut.edu.cn";
export const affairsLogin = "/auth?service=" + encodeURIComponent(affairs + "/#/");
export const accessOrigin = "http://menjin.dlut.edu.cn";
export const accessEntry = "/cser/static/menjin/index.html";
const signIn = new URL(login);

export class CampusError extends Error {
  status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

// 各业务站独立维护内存会话，统一认证 Cookie 只发给认证中心。
export class SchoolConnection {
  protected readonly jar = new CookieJar();
  private sso: CookieJar;
  private origin: string;
  private entry: string;
  protected readonly request: typeof fetch;
  private signingIn?: Promise<void>;
  readonly webvpn: boolean;

  constructor(session: CookieJar, origin: string, entry: string, request = fetch, webvpn = false) {
    this.sso = session.cloneSync()!;
    this.origin = origin;
    this.entry = entry;
    this.request = request;
    this.webvpn = webvpn;
  }

  private async visit(
    url: URL,
    json: boolean,
    post?: { headers: Record<string, string>; body: URLSearchParams | string },
    extraHeaders?: Record<string, string>,
  ) {
    const cas = url.origin === signIn.origin;
    const gateway = this.webvpn && url.origin === webVpnOrigin && url.pathname === "/login";
    if (url.username || url.password || (cas ? url.pathname !== signIn.pathname : !gateway && url.origin !== this.origin)) {
      throw new CampusError("学校返回了非预期地址，已停止访问。");
    }
    // 仅在发请求时转换业务地址。认证中心始终直连，独立签发网关和业务系统的服务票据。
    const target = this.webvpn && !cas && !gateway ? new URL(webVpnUrl(url.href)) : url;
    const jar = cas ? this.sso : this.jar;
    const headers = new Headers({
      "User-Agent": userAgent,
      "Accept": json ? "application/json, text/javascript, */*; q=0.01" : "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9",
    });
    if (json) headers.set("X-Requested-With", "XMLHttpRequest");
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
      const referer = headers.get("Referer");
      if (referer) headers.set("Referer", this.webvpn ? webVpnUrl(referer) : referer);
    }
    if (post) {
      for (const [key, value] of Object.entries(post.headers)) headers.set(key, value);
      headers.set("Origin", target.origin);
      const referer = headers.get("Referer") ?? new URL(this.entry, this.origin).href;
      headers.set("Referer", this.webvpn ? webVpnUrl(referer) : referer);
    }
    const cookies = jar.getCookieStringSync(target);
    if (cookies) headers.set("Cookie", cookies);
    const response = await this.request(target, {
      cache: "no-store", redirect: "manual", headers, signal: AbortSignal.timeout(15000),
      ...(post && { method: "POST", body: post.body }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      jar.setCookieSync(cookie, target, { ignoreError: true });
    }
    return response;
  }

  protected postForm(path: string, body: URLSearchParams, headers: Record<string, string>) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new CampusError("业务请求地址不匹配。");
    return this.visit(url, true, { body, headers });
  }

  async postAffairs(action:
    | { role: string; prefix?: "" | "/rcgl" | "/xglckz" }
    | { path: "appManagement/getAllAppInfo" | "CollectAppManagement/insert" | "CollectAppManagement/delete"; body: object },
  ) {
    if (this.origin !== affairs) throw new CampusError("学工应用仅支持智慧学工连接。");
    await this.connect();
    const prefix = "role" in action ? (action.prefix ?? "") : "";
    const response = "role" in action
      ? await this.postForm(`${prefix}/tryLoginUserInfo?priority=token`, new URLSearchParams(), {
          // 学工公共客户端按业务和角色返回当前用户的应用权限。
          "Content-Type": "application/x-www-form-urlencoded", Referer: `${affairs}${prefix}/`,
          gatewayAppId: "ly-sm", logAppId: "ly-sm", loginUserRoleIds: action.role,
        })
      : await this.visit(new URL("/api/zhxg-fwgl/" + action.path, affairs), true, {
          headers: { "Content-Type": "application/json;charset=UTF-8", Referer: affairs + "/" },
          body: JSON.stringify(action.body),
        });
    if ([302, 401, 403].includes(response.status)) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
    if (!response.ok) throw new CampusError(`智慧学工返回 HTTP ${response.status}，请稍后再试。`);
    const result = await response.json();
    if ("role" in action) {
      if (!result?.meta?.success) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
    } else if (result?.code !== 200) {
      if ([401, 403].includes(result?.code)) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
      throw new CampusError("智慧学工未能完成请求，请刷新应用。");
    }
    return result.data;
  }

  // 日常服务代理：仅放行同源 /api/、/rcgl/api/、/xglckz/api/、/xglckz/bpm/，校内外自动复用 CAS 与 WebVPN 会话。
  async requestAffairs(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) {
    if (this.origin !== affairs) throw new CampusError("学工应用仅支持智慧学工连接。");
    const url = URL.parse(path, affairs);
    const allowed = ["/api/", "/rcgl/api/", "/xglckz/api/", "/xglckz/bpm/"];
    if (!url || url.origin !== affairs || !allowed.some(p => url.pathname.startsWith(p)) || url.username || url.password) {
      throw new CampusError("学工请求地址无效。", 400);
    }
    await this.connect();
    const subPrefix = url.pathname.startsWith("/rcgl/") ? "/rcgl/"
      : url.pathname.startsWith("/xglckz/") ? "/xglckz/" : "/";
    const baseHeaders: Record<string, string> = {
      Referer: affairs + subPrefix,
      gatewayAppId: "ly-sm",
      ...(extraHeaders ?? {}),
    };
    const response = method === "GET"
      ? await this.visit(url, true, undefined, baseHeaders)
      : await this.visit(url, true, {
          headers: { "Content-Type": "application/json;charset=UTF-8", ...baseHeaders },
          body: body === undefined ? "" : JSON.stringify(body),
        });
    if ([302, 401, 403].includes(response.status)) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
    if (!response.ok) throw new CampusError(`智慧学工返回 HTTP ${response.status}，请稍后再试。`);
    const result = await response.json();
    const code = result?.code ?? result?.meta?.statusCode;
    if (code === 401 || code === 403) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
    if (result?.meta && result.meta.success === false) {
      const msg = typeof result.meta.message === "string" && result.meta.message ? result.meta.message : "智慧学工未能完成请求。";
      throw new CampusError(msg);
    }
    if (result?.code !== undefined && Number(result.code) !== 200) {
      const msg = [result.msg, result.message].find(v => typeof v === "string" && v.trim()) ?? "智慧学工未能完成请求。";
      throw new CampusError(msg);
    }
    return Object.hasOwn(result, "data") ? result.data : result;
  }

  async querySchedule(resource: "timetable-layout" | "datum", body: object) {
    if (this.origin !== teaching) throw new CampusError("课表仅支持教务连接。");
    await this.connect();
    const response = await this.visit(new URL(`/student/ws/schedule-table/${resource}`, teaching), true, {
      headers: { "Content-Type": "application/json", Referer: teaching + "/student/for-std/course-table" },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403 || response.status === 302) {
      throw new CampusError("教务会话已失效，请重新登录。", 401);
    }
    if (!response.ok) throw new CampusError(`课表查询失败，教务返回 HTTP ${response.status}。`);
    return (await response.json()).result;
  }

  private async loginCallback(location: string | null, expected: URL) {
    const address = URL.parse(location ?? "", this.webvpn ? webVpnOrigin : this.origin);
    const url = this.webvpn && address ? originalUrl(address) : address;
    const callback = URL.parse(url?.searchParams.get("service") ?? "");
    if (!url || url.origin !== signIn.origin || url.pathname !== signIn.pathname ||
        callback?.origin !== expected.origin || callback.pathname !== expected.pathname || callback.username || callback.password ||
        (expected.origin === webVpnOrigin && callback.href !== webVpnLogin)) {
      throw new CampusError("业务系统未返回预期的统一认证入口。");
    }
    const response = await this.visit(url, false);
    await response.body?.cancel();
    const target = URL.parse(response.headers.get("location") ?? "", url);
    if (response.status !== 302 || !target || target.origin !== callback.origin ||
        target.pathname !== callback.pathname || target.username || target.password || !target.searchParams.get("ticket")) {
      throw new CampusError("统一认证已失效或需要再次验证，请重新登录。", 401);
    }
    return target;
  }

  private async establish() {
    if (this.webvpn) {
      const entry = new URL(webVpnLogin);
      const start = await this.visit(entry, false);
      await start.body?.cancel();
      const ticket = await this.loginCallback(start.headers.get("location"), entry);
      const gateway = await this.visit(ticket, false);
      await gateway.body?.cancel();
      const landing = URL.parse(gateway.headers.get("location") ?? "", entry);
      if (gateway.status !== 302 || landing?.origin !== webVpnOrigin || landing.pathname !== "/wengine-vpn-token-login") {
        throw new CampusError("学校 WebVPN 未能完成认证，请重新登录。", 401);
      }
    }
    const initial = await this.visit(new URL(this.entry, this.origin), false);
    await initial.body?.cancel();
    const path = this.origin === affairs ? "/shiro-cas" : this.origin === accessOrigin ? accessEntry : teachingLogin;
    const target = await this.loginCallback(initial.headers.get("location"), new URL(path, this.origin));
    const landing = await this.retrieve(target, false);
    await landing.response.body?.cancel();
  }

  async connect() {
    if (!this.signingIn) {
      this.signingIn = this.establish().catch(error => {
        this.signingIn = undefined;
        throw error;
      });
    }
    await this.signingIn;
  }

  private async retrieve(url: URL, json: boolean) {
    for (let i = 0; i < 8; i++) {
      if (url.origin === signIn.origin) {
        this.signingIn = undefined;
        throw new CampusError("业务会话已失效，请重新加载。", 401);
      }
      const response = await this.visit(url, json);
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, this.webvpn ? webVpnUrl(url.href) : url);
        if (this.webvpn) {
          url = originalUrl(url);
          if (url.origin === webVpnOrigin) throw new CampusError("WebVPN 会话失效，请重新加载。", 401);
        }
        continue;
      }
      // 教务成功登录时也经过 /student/login，再跳转至首页。只有停在登录表单才是失效。
      if (url.pathname === "/student/login") {
        this.signingIn = undefined;
        throw new CampusError("教务会话已失效，请重新登录。", 401);
      }
      if (!response.ok) {
        const denied = response.status === 401 || response.status === 403;
        if (denied) this.signingIn = undefined;
        throw new CampusError(`学校服务返回 HTTP ${response.status}，请稍后再试。`, denied ? response.status : 502);
      }
      return { response, url };
    }
    throw new CampusError("学校服务重定向次数过多。");
  }

  async get(path: string, json = false) {
    await this.connect();
    return this.retrieve(new URL(path, this.origin), json);
  }
}
