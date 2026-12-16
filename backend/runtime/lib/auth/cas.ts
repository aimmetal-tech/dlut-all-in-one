import { load } from "cheerio";
import { Cookie, CookieJar } from "tough-cookie";
import { AuthError, AuthUnavailable } from "./errors.ts";

export const service = "https://portal.dlut.edu.cn/tp/index.html";
export const login = "https://sso.dlut.edu.cn/cas/login";
const casOrigin = new URL(login).origin;
const portalOrigin = new URL(service).origin;
export const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

function isCasTicket(cookie: Cookie) {
  return cookie.key === "CASTGC" || cookie.key === "TGC";
}

export function casTicketExpiry(jar: CookieJar) {
  const tickets = jar.getCookiesSync(login).filter(isCasTicket);
  if (!tickets.length) return;
  return Math.min(...tickets.map(({ expires }) => expires instanceof Date ? expires.getTime() : Infinity));
}

type Form = { action: string; fields: Record<string, string> };
export type LoginFlow =
  | { stage: "idle" | "expired" }
  | { stage: "saved"; refreshAt?: number; method?: "web" }
  | (Form & { stage: "credentials"; captcha?: string; rejection?: "captcha" | "credentials" | "restart" })
  | (Form & { stage: "sms"; captcha: string; resendAt: number })
  | (Form & { stage: "device" });

function trustedUrl(raw: string, base: string, origin: string) {
  const url = URL.parse(raw, base);
  if (!url || url.origin !== origin || url.username || url.password) {
    throw new AuthError("unavailable", "学校返回了非预期地址，已停止登录。");
  }
  return url.href;
}

function parseForm(html: string, url: string, resendAt: number): LoginFlow {
  const $ = load(html);
  const form = $("form#loginForm");
  const target = form.attr("action");
  if (!target) throw new AuthError("unavailable", "未识别学校登录页面。");
  const action = trustedUrl(target, url, casOrigin);
  const fields: Record<string, string> = Object.create(null);
  form.find('input[type="hidden"][name]').each((_, input) => {
    fields[$(input).attr("name")!] = $(input).attr("value") ?? "";
  });
  const { execution, _eventId, RelayState } = fields;
  const device = form.find('[name="check_user_device"]').length;
  const sms = form.find('[name="PM1"]').length;
  if (!execution || !_eventId || !(device || sms ? RelayState : fields.lt)) {
    throw new AuthError("unavailable", "学校登录表单不完整。");
  }
  const challenge = { action, fields: { execution, _eventId, RelayState } };
  if (device) return { stage: "device", ...challenge };
  if (sms) {
    const src = $("#codeImage_mobile").attr("src");
    if (!src) throw new AuthError("captchaImage", "学校未提供图形验证码。");
    return { stage: "sms", ...challenge, captcha: trustedUrl(src, url, casOrigin), resendAt };
  }
  const result: Extract<LoginFlow, { stage: "credentials" }> = { stage: "credentials", action, fields };
  // 同一页还有短信登录区，账号登录只读取当前密码表单里的图形验证。
  const account = form.find("#password_login_content");
  if (account.find('input[name="code"]:not([type="hidden"])').length) {
    const src = account.find("img#codeImage").attr("src");
    if (!src) throw new AuthError("captchaImage");
    result.captcha = trustedUrl(src, url, casOrigin);
  }
  const message = $("#errormsg").text().replace(/\s+/g, "");
  if (/验证码(?:有误|错误|不正确|无效|不匹配|已失效|已过期)/.test(message)) result.rejection = "captcha";
  else if (/(?:登录|验证|会话|页面)(?:已)?(?:过期|失效|超时)/.test(message)) result.rejection = "restart";
  else if (/(?:密码|口令)(?:有误|错误|不正确|不匹配)(?:[，。！,!]|$)/.test(message)) result.rejection = "credentials";
  return result;
}

export class CasClient {
  jar = new CookieJar();
  private request: typeof fetch;

  constructor(request: typeof fetch) {
    this.request = request;
  }

  private async send(url: string, options: { body?: URLSearchParams; referer?: string; image?: boolean } = {}) {
    const headers = new Headers({
      "User-Agent": userAgent,
      "Accept": options.image ? "image/jpeg,image/*" : "text/html,application/xhtml+xml,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    });
    const cookies = this.jar.getCookiesSync(url)
      .filter(cookie => url.startsWith(casOrigin + "/") || !isCasTicket(cookie))
      .map(cookie => cookie.cookieString()).join("; ");
    if (cookies) headers.set("Cookie", cookies);
    if (options.referer) headers.set("Referer", options.referer);
    if (options.body) headers.set("Origin", casOrigin);
    const response = await this.request(url, {
      headers,
      method: options.body ? "POST" : "GET",
      body: options.body,
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    for (const raw of response.headers.getSetCookie()) {
      const cookie = Cookie.parse(raw);
      if (!cookie) continue;
      if (typeof cookie.maxAge === "number" && cookie.maxAge > 0) {
        cookie.expires = new Date(Date.now() + 1000 * cookie.maxAge);
        cookie.maxAge = null;
      }
      this.jar.setCookieSync(cookie, url, { ignoreError: true });
    }
    return response;
  }

  async authenticate(target: string, body?: URLSearchParams, resendAt = 0): Promise<LoginFlow> {
    let url = trustedUrl(target, login, casOrigin);
    let portal = false;
    for (let step = 0; step < 10; step++) {
      const response = await this.send(url, body ? { body, referer: url } : {});
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        const next = URL.parse(location, url);
        if (!portal && next && next.origin + next.pathname === service && next.searchParams.get("ticket")) {
          portal = true;
        }
        url = trustedUrl(location, url, portal ? portalOrigin : casOrigin);
        body = undefined;
        continue;
      }
      if (!response.ok) {
        const detail = `学校认证服务返回 HTTP ${response.status}`;
        if (response.status >= 500) throw new AuthUnavailable("unavailable", detail);
        throw new AuthError("unavailable", detail);
      }
      if (!portal) return parseForm(await response.text(), url, resendAt);
      await response.arrayBuffer();
      if (!this.hasCookies()) throw new AuthError("unavailable", "认证完成，但未收到可保存的学校会话。");
      return { stage: "saved", refreshAt: this.nextRefresh() };
    }
    throw new AuthError("unavailable", "学校登录跳转次数过多。");
  }

  hasCookies() {
    return [login, service].some(url => this.jar.getCookiesSync(url).length > 0);
  }

  ticketExpiry() {
    return casTicketExpiry(this.jar);
  }

  private nextRefresh() {
    const expiry = this.ticketExpiry();
    if (expiry === undefined) return;
    const now = Date.now();
    return now + (expiry === Infinity ? 2 * 60 * 60_000 : Math.max(0, expiry - now) / 2);
  }

  async captcha(flow: Extract<LoginFlow, { stage: "sms" | "credentials" }>) {
    if (!flow.captcha) throw new AuthError("restart");
    const url = trustedUrl(flow.captcha, login, casOrigin);
    const response = await this.send(url, { referer: flow.action, image: true });
    const image = new Uint8Array(await response.arrayBuffer());
    const jpeg = image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
    const png = image[0] === 0x89 && image[1] === 0x50 && image[2] === 0x4e && image[3] === 0x47;
    if (!response.ok || !(jpeg || png)) {
      throw new AuthError("captchaImage");
    }
    return image;
  }

  async sendSMS(flow: Extract<LoginFlow, { stage: "sms" }>, code: string) {
    const url = new URL("recheckcode", trustedUrl(flow.action, login, casOrigin));
    url.searchParams.set("code", code);
    const response = await this.send(url.href, { referer: flow.action });
    await response.body?.cancel();
    const status = response.headers.getSetCookie()
      .map(raw => Cookie.parse(raw))
      .find(cookie => cookie?.key === "recheck_mobile_error_info")?.value;
    if (!response.ok || status !== "success") {
      switch (status) {
        case "img_code_error": throw new AuthError("smsCaptcha");
        case "error1": throw new AuthError("smsFrequent");
        case "error2": throw new AuthError("smsLimit");
        case "user_not_exist": throw new AuthError("smsUnbound");
        default: throw new AuthError("smsFailed");
      }
    }
  }
}
