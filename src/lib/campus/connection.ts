import { CookieJar } from "tough-cookie";
import { login, userAgent } from "../auth/cas.ts";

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
  private request: typeof fetch;
  private signingIn?: Promise<void>;

  constructor(session: CookieJar, origin: string, entry: string, request = fetch) {
    this.sso = session.cloneSync()!;
    this.origin = origin;
    this.entry = entry;
    this.request = request;
  }

  private async visit(url: URL, json: boolean, post?: { headers: Record<string, string>; body: URLSearchParams | string }) {
    const cas = url.origin === signIn.origin;
    if (url.username || url.password || (cas ? url.pathname !== signIn.pathname : url.origin !== this.origin)) {
      throw new CampusError("学校返回了非预期地址，已停止访问。");
    }
    const jar = cas ? this.sso : this.jar;
    const headers = new Headers({
      "User-Agent": userAgent,
      "Accept": json ? "application/json, text/javascript, */*; q=0.01" : "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9",
    });
    if (json) headers.set("X-Requested-With", "XMLHttpRequest");
    if (post) {
      for (const [key, value] of Object.entries(post.headers)) headers.set(key, value);
      headers.set("Origin", this.origin);
      if (!headers.has("Referer")) headers.set("Referer", new URL(this.entry, this.origin).href);
    }
    const cookies = jar.getCookieStringSync(url);
    if (cookies) headers.set("Cookie", cookies);
    const response = await this.request(url, {
      cache: "no-store", redirect: "manual", headers, signal: AbortSignal.timeout(15000),
      ...(post && { method: "POST", body: post.body }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      jar.setCookieSync(cookie, url, { ignoreError: true });
    }
    return response;
  }

  protected postForm(path: string, body: URLSearchParams, headers: Record<string, string>) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new CampusError("业务请求地址不匹配。");
    return this.visit(url, true, { body, headers });
  }

  async postAffairs(action:
    | { role: string }
    | { path: "appManagement/getAllAppInfo" | "CollectAppManagement/insert" | "CollectAppManagement/delete"; body: object },
  ) {
    if (this.origin !== affairs) throw new CampusError("学工应用仅支持智慧学工连接。");
    await this.connect();
    const response = "role" in action
      ? await this.postForm("/tryLoginUserInfo?priority=token", new URLSearchParams(), {
          // 学工公共客户端按业务和角色返回当前用户的应用权限。
          "Content-Type": "application/x-www-form-urlencoded", Referer: affairs + "/",
          gatewayAppId: "ly-sm", loginUserRoleIds: action.role,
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

  private async loginCallback(location: string | null) {
    const url = URL.parse(location ?? "", this.origin);
    const callback = URL.parse(url?.searchParams.get("service") ?? "");
    const path = this.origin === affairs ? "/shiro-cas" : this.origin === accessOrigin ? accessEntry : teachingLogin;
    if (!url || url.origin !== signIn.origin || url.pathname !== signIn.pathname ||
        callback?.origin !== this.origin || callback.pathname !== path || callback.username || callback.password) {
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
    const initial = await this.visit(new URL(this.entry, this.origin), false);
    await initial.body?.cancel();
    const target = await this.loginCallback(initial.headers.get("location"));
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
        url = new URL(location, url);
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
