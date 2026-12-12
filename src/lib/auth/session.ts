import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CookieJar } from "tough-cookie";
import { AuthError, CasClient, login, service, type LoginFlow } from "./cas.ts";
import { strEnc } from "./credentials.ts";
import type { AuthAction, AuthStatus } from "./types.ts";

// 各路由使用同一个本机会话的随机版本号。它不参与认证，也不写入会话文件。
const local = globalThis as typeof globalThis & { dlutAccountVersions?: WeakMap<CookieJar, string> };
const versions = local.dlutAccountVersions ??= new WeakMap<CookieJar, string>();
export function accountVersion(jar: CookieJar): string {
  let version = versions.get(jar);
  if (!version) {
    version = crypto.randomUUID();
    versions.set(jar, version);
  }
  return version;
}

export class LocalSession {
  private file: string;
  private cas: CasClient;
  private flow: LoginFlow = { stage: "idle" };
  private loaded = false;
  private loading?: Promise<void>;

  constructor(file: string, request: typeof fetch) {
    this.file = file;
    this.cas = new CasClient(request);
  }

  private async load() {
    const content = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (this.loaded) return;
    if (content !== undefined) {
      const { flow, cookies } = JSON.parse(content);
      if (!["sms", "device", "saved"].includes(flow.stage) || !Array.isArray(cookies.cookies)) {
        throw new AuthError("本机会话记录损坏，请清除后重新登录。");
      }
      this.cas.jar = CookieJar.deserializeSync(cookies);
      this.flow = flow;
    }
    this.loaded = true;
  }

  async restore() {
    if (!this.loaded) {
      this.loading ??= this.load().finally(() => { this.loading = undefined; });
      await this.loading;
    }
    if (["saved", "sms", "device"].includes(this.flow.stage) && !this.cas.hasCookies()) {
      await this.clear();
      this.flow = { stage: "expired" };
    }
  }

  status(): AuthStatus {
    const { stage } = this.flow;
    return this.flow.stage === "sms" ? { stage, resendAt: this.flow.resendAt } : { stage };
  }

  get version() {
    return this.flow.stage === "saved" ? accountVersion(this.cas.jar) : undefined;
  }

  async schoolSession() {
    await this.restore();
    return this.flow.stage === "saved" ? this.cas.jar : null;
  }

  async clear() {
    await rm(this.file, { force: true });
    this.flow = { stage: "idle" };
    this.cas.jar = new CookieJar();
    this.loaded = true;
  }

  private async save(flow: LoginFlow) {
    if (flow.stage === "credentials") {
      if (this.flow.stage !== "idle" && this.flow.stage !== "credentials") {
        await rm(this.file, { force: true });
      }
    } else {
      const temp = `${this.file}.${process.pid}.tmp`;
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const cookies = this.cas.jar.serializeSync();
        await writeFile(temp, JSON.stringify({ flow, cookies }), { mode: 0o600 });
        await rename(temp, this.file);
        // 重新认证可能换了账号，不能再命中上一次登录的业务连接和缓存。
        if (flow.stage === "saved") this.cas.jar = CookieJar.deserializeSync(cookies!);
      } finally {
        await rm(temp, { force: true });
      }
    }
    this.flow = flow;
  }

  async captcha() {
    if (this.flow.stage !== "sms") throw new AuthError("请重新开始登录。");
    const image = await this.cas.captcha(this.flow);
    await this.save(this.flow);
    return image;
  }

  async submit(input: AuthAction) {
    const flow = this.flow;
    if (input.action === "start") {
      if (flow.stage === "sms" || flow.stage === "device") return;
      const url = new URL(login);
      url.searchParams.set("service", service);
      const next = await this.cas.authenticate(url.href);
      await this.save(next);
      if (flow.stage === "saved" && next.stage === "credentials") {
        throw new AuthError("学校会话已失效，请重新登录。");
      }
      return;
    }

    if (input.action === "sendSMS" && flow.stage === "sms") {
      if (flow.resendAt > Date.now()) throw new AuthError("短信已发送，请稍后再试。");
      await this.cas.sendSMS(flow, input.code.trim());
      await this.save({ ...flow, resendAt: Date.now() + 60000 });
      return;
    }

    if (flow.stage !== input.action || !("fields" in flow)) {
      throw new AuthError("登录步骤已变化，请按当前页面继续。");
    }
    const fields = new URLSearchParams(flow.fields);
    if (input.action === "credentials") {
      const user = input.username.trim();
      const password = input.password;
      fields.set("rsa", strEnc(user + password + flow.fields.lt, "1", "2", "3"));
      fields.set("ul", String(user.length));
      fields.set("pl", String(password.length));
      fields.set("sl", "0");
    } else if (input.action === "sms") {
      fields.set("PM1", input.code.trim());
    } else if (input.action === "device") {
      fields.set("check_user_device", String(input.trust));
    }
    const next = await this.cas.authenticate(flow.action, fields, flow.stage === "sms" ? flow.resendAt : 0);
    await this.save(next);
    if (next.stage === "credentials") {
      throw new AuthError(flow.stage === "credentials" ? "账号或密码有误，请重新输入。" : "验证已过期，请重新登录。");
    }
    if (next.stage === "sms" && flow.stage === "sms") throw new AuthError("短信验证码有误，请重新输入。");
    if (next.stage === "device" && flow.stage === "device") throw new AuthError("设备确认未通过，请重试。");
  }
}
