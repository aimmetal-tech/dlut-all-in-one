import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CookieJar } from "tough-cookie";
import type { StudentProfile } from "../campus/types.ts";
import { AuthError, CasClient, login, service, type LoginFlow } from "./cas.ts";
import { strEnc } from "./credentials.ts";
import type { AuthAction, AuthStatus } from "./types.ts";

type RefreshTrigger = "due" | "unscheduled" | "missing_ticket" | "manual" | "restore";
type TicketExpiry = "extended" | "unchanged" | "shortened" | "unknown" | "missing";

function passwordFields(flow: Extract<LoginFlow, { stage: "credentials" }>, user: string, password: string) {
  const fields = new URLSearchParams(flow.fields);
  fields.set("rsa", strEnc(user + password + flow.fields.lt, "1", "2", "3"));
  fields.set("ul", String(user.length));
  fields.set("pl", String(password.length));
  fields.set("sl", "0");
  return fields;
}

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
  private queue = Promise.resolve();
  private attemptedAt = -Infinity;
  private profile?: StudentProfile;
  private request: typeof fetch;
  private resetProfile: () => void;

  constructor(file: string, request: typeof fetch, resetProfile = () => {}) {
    this.resetProfile = resetProfile;
    this.file = file;
    this.request = request;
    this.cas = new CasClient(request);
  }

  // 校园读取也可能触发续期，与登录、验证和退出共用当前用户的认证队列。
  runExclusive<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load() {
    const content = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (content !== undefined) {
      const { flow, cookies } = JSON.parse(content);
      if (!["sms", "device", "saved"].includes(flow.stage) || !Array.isArray(cookies.cookies) ||
          (flow.refreshAt !== undefined && !Number.isFinite(flow.refreshAt))) {
        throw new AuthError("本机会话记录损坏，请清除后重新登录。");
      }
      this.cas.jar = CookieJar.deserializeSync(cookies);
      this.flow = flow;
    }
    this.loaded = true;
  }

  async restore(active?: () => boolean) {
    if (!this.loaded) await this.load();
    if (["saved", "sms", "device"].includes(this.flow.stage) && !this.cas.hasCookies()) {
      if (this.flow.stage === "saved") this.logRefresh("local", "expired", this.flow.refreshAt, 0);
      await this.clear();
      this.flow = { stage: "expired" };
    }
    if (!active || this.flow.stage !== "saved" || performance.now() - this.attemptedAt < 10 * 60_000) return;
    const trigger = this.cas.ticketExpiry() === undefined ? "missing_ticket" :
      this.flow.refreshAt === undefined ? "unscheduled" : Date.now() >= this.flow.refreshAt ? "due" : null;
    if (trigger && active()) await this.refresh(active, trigger);
  }

  status(): AuthStatus {
    const { stage } = this.flow;
    const result: AuthStatus = { stage };
    if (this.flow.stage === "sms") result.resendAt = this.flow.resendAt;
    return result;
  }

  get version() {
    return this.flow.stage === "saved" ? accountVersion(this.cas.jar) : undefined;
  }

  // 仅用于重新打开页面时展示。过期连接的响应不能写入新登录。
  setProfile(jar: CookieJar, profile: StudentProfile | undefined) {
    if (this.flow.stage === "saved" && this.cas.jar === jar) this.profile = profile;
  }

  get currentProfile() {
    return this.profile;
  }

  // 仅在读取入口传入站点有效性检查。写入及在途请求的身份复核只读取本地状态。
  schoolSession(active?: () => boolean) {
    return this.runExclusive(async () => {
      await this.restore(active);
      return this.flow.stage === "saved" ? this.cas.jar : null;
    });
  }

  async clear() {
    this.resetProfile();
    await rm(this.file, { force: true });
    this.attemptedAt = -Infinity;
    this.profile = undefined;
    this.flow = { stage: "idle" };
    this.cas.jar = new CookieJar();
    this.loaded = true;
  }

  private async save(flow: LoginFlow, client = this.cas) {
    if (flow.stage !== "saved" || this.flow.stage !== "saved") this.resetProfile();
    if (flow.stage === "credentials") {
      if (this.flow.stage !== "idle" && this.flow.stage !== "credentials") {
        await rm(this.file, { force: true });
      }
    } else {
      const temp = `${this.file}.${process.pid}.tmp`;
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const cookies = client.jar.serializeSync();
        await writeFile(temp, JSON.stringify({ flow, cookies }), { mode: 0o600 });
        await rename(temp, this.file);
        // 重新认证可能换了账号，不能再命中上一次登录的业务连接和缓存。
        if (flow.stage === "saved") client.jar = CookieJar.deserializeSync(cookies!);
      } finally {
        await rm(temp, { force: true });
      }
    }
    if (flow.stage !== "saved") this.profile = undefined;
    this.cas = client;
    this.flow = flow;
  }

  async captcha() {
    if (this.flow.stage !== "sms") throw new AuthError("请重新开始登录。");
    const image = await this.cas.captcha(this.flow);
    await this.save(this.flow);
    return image;
  }

  private logRefresh(trigger: RefreshTrigger | "local", result: string, scheduledAt: number | undefined,
    durationMs: number, ticketExpiry?: TicketExpiry) {
    const next = result === "success" && this.flow.stage === "saved" ? this.flow.refreshAt : undefined;
    console.info(JSON.stringify({
      event: "school_session_refresh", at: new Date().toISOString(),
      accountRef: createHash("sha256").update(this.file).digest("hex").slice(0, 12),
      trigger, result, ticketExpiry, durationMs: Math.round(durationMs),
      scheduledAt: scheduledAt === undefined ? null : new Date(scheduledAt).toJSON(),
      nextRefreshAt: next === undefined ? null : new Date(next).toJSON(),
    }));
  }

  // 使用独立 Cookie 副本，网络失败或工具箱中途退出时不覆盖原会话。
  private async refresh(active: () => boolean, trigger: RefreshTrigger) {
    const previous = this.flow;
    const started = performance.now();
    const automatic = trigger !== "manual";
    this.attemptedAt = automatic ? started : -Infinity;
    const client = new CasClient(this.request);
    client.jar = this.cas.jar.cloneSync()!;
    const before = client.ticketExpiry();
    let ticketExpiry: TicketExpiry | undefined;
    const url = new URL(login);
    url.searchParams.set("service", service);
    let result = "request_error";
    try {
      const next = await client.authenticate(url.href);
      if (!active()) {
        result = "discarded";
        return;
      }
      if (previous.stage === "saved" && next.stage === "saved") {
        const after = client.ticketExpiry();
        if (after === undefined) ticketExpiry = "missing";
        else if (before === undefined || before === Infinity || after === Infinity) ticketExpiry = "unknown";
        else if (after > before) ticketExpiry = "extended";
        else if (after < before) ticketExpiry = "shortened";
        else ticketExpiry = "unchanged";
        // 提前验证通过不等于延期。没有延期证据时，不推迟原本即将到来的检查。
        if (ticketExpiry !== "extended" && previous.refreshAt !== undefined && previous.refreshAt > Date.now() &&
            next.refreshAt !== undefined && next.refreshAt > previous.refreshAt) {
          next.refreshAt = previous.refreshAt;
        }
      }
      result = "save_error";
      if (!automatic) this.resetProfile();
      await this.save(next, client);
      if (!automatic) this.profile = undefined;
      result = next.stage === "saved" ? "success" : next.stage;
    } catch (error) {
      if (error instanceof AuthError) result = "cas_error";
      if (error instanceof Error && error.name === "TimeoutError") result = "timeout";
      throw error;
    } finally {
      if (previous.stage === "saved") {
        this.logRefresh(trigger, result, previous.refreshAt, performance.now() - started, ticketExpiry);
      }
    }
  }

  async submit(input: AuthAction, active = () => true) {
    const flow = this.flow;
    if (input.action === "cancel") {
      if (flow.stage !== "sms" && flow.stage !== "device") throw new AuthError("登录步骤已变化，请刷新。");
      await this.clear();
      return;
    }
    if (input.action === "start" || input.action === "restore") {
      if (flow.stage === "sms" || flow.stage === "device") return;
      if (input.action === "restore" && this.version !== input.version) return;
      await this.refresh(active, input.action === "restore" ? "restore" : "manual");
      if (flow.stage === "saved" && this.flow.stage === "credentials") {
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
    let fields = new URLSearchParams(flow.fields);
    if (input.action === "credentials" && flow.stage === "credentials") {
      fields = passwordFields(flow, input.username.trim(), input.password);
    } else if (input.action === "sms") {
      fields.set("PM1", input.code.trim());
    } else if (input.action === "device") {
      fields.set("check_user_device", String(input.trust));
    }
    const next = await this.cas.authenticate(flow.action, fields, flow.stage === "sms" ? flow.resendAt : 0);
    if (!active()) {
      await this.clear();
      return;
    }
    await this.save(next);
    if (next.stage === "credentials") {
      throw new AuthError(flow.stage === "credentials" ? "账号或密码有误，请重新输入。" : "验证已过期，请重新登录。");
    }
    if (next.stage === "sms" && flow.stage === "sms") throw new AuthError("短信验证码有误，请重新输入。");
    if (next.stage === "device" && flow.stage === "device") throw new AuthError("设备确认未通过，请重试。");
  }
}
