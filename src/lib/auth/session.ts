import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CookieJar } from "tough-cookie";
import { AuthError, CasClient, login, service, type LoginFlow } from "./cas.ts";
import { strEnc } from "./credentials.ts";
import type { AuthAction, AuthStatus } from "./types.ts";
import { CredentialVault } from "./vault.ts";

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
  private loading?: Promise<void>;

  private vault: CredentialVault;
  private pending?: Buffer;
  private expiry?: NodeJS.Timeout;
  private request: typeof fetch;

  constructor(file: string, request: typeof fetch, secret?: string) {
    this.file = file;
    this.request = request;
    this.vault = new CredentialVault(dirname(file), secret);
    this.cas = new CasClient(request);
  }

  private async load() {
    await this.vault.load();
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

  private async loadAndExpire() {
    if (!this.loaded) {
      await this.load();
    }
    if (["saved", "sms", "device"].includes(this.flow.stage) && !this.cas.hasCookies()) {
      if (this.flow.stage !== "saved") await this.vault.pause();
      await this.clear();
      this.flow = { stage: "expired" };
    }
  }

  async restore() {
    this.loading ??= this.loadAndExpire().finally(() => { this.loading = undefined; });
    await this.loading;
  }

  status(): AuthStatus {
    const { stage } = this.flow;
    const result: AuthStatus = { stage };
    if (this.flow.stage === "sms") result.resendAt = this.flow.resendAt;
    if (this.vault.state) result.autoLogin = this.vault.state;
    return result;
  }

  get version() {
    return this.flow.stage === "saved" ? accountVersion(this.cas.jar) : undefined;
  }

  async schoolSession() {
    await this.restore();
    return this.flow.stage === "saved" ? this.cas.jar : null;
  }

  private discardPending() {
    clearTimeout(this.expiry);
    this.pending = undefined;
  }

  async forget() {
    this.discardPending();
    await this.vault.forget();
  }

  async clear() {
    this.discardPending();
    await rm(this.file, { force: true });
    this.flow = { stage: "idle" };
    this.cas.jar = new CookieJar();
    this.loaded = true;
  }

  private async save(flow: LoginFlow, client = this.cas) {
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
    this.cas = client;
    this.flow = flow;
  }

  async captcha() {
    if (this.flow.stage !== "sms") throw new AuthError("请重新开始登录。");
    const image = await this.cas.captcha(this.flow);
    await this.save(this.flow);
    return image;
  }

  // 同一认证队列中只处理仍对应失败请求的版本。使用独立 Cookie 副本，网络失败不污染原会话。
  private async recover(version: string | undefined, active: () => boolean) {
    if (this.version !== version || this.flow.stage === "sms" || this.flow.stage === "device") return;
    if (this.vault.state !== "on") return;
    const client = new CasClient(this.request);
    client.jar = this.cas.jar.cloneSync()!;
    const url = new URL(login);
    url.searchParams.set("service", service);
    let next = await client.authenticate(url.href);
    if (!active()) return;
    if (next.stage === "credentials") {
      const { username, password } = this.vault.read()!;
      next = await client.authenticate(next.action, passwordFields(next, username, password));
      if (!active()) return;
      if (next.stage === "credentials") await this.vault.pause();
    }
    await this.save(next, client);
    if (next.stage === "credentials") throw new AuthError("自动登录已暂停，请重新输入大工账号和密码。");
  }

  async submit(input: AuthAction, active = () => true) {
    const flow = this.flow;
    if (input.action === "restore") return this.recover(input.version, active);
    if (input.action === "forget") return this.forget();
    if (input.action === "cancel") {
      if (flow.stage !== "sms" && flow.stage !== "device") throw new AuthError("登录步骤已变化，请刷新。");
      await this.vault.pause();
      await this.clear();
      return;
    }
    if (input.action === "start") {
      if (flow.stage === "sms" || flow.stage === "device") return;
      const url = new URL(login);
      url.searchParams.set("service", service);
      const client = new CasClient(this.request);
      client.jar = this.cas.jar.cloneSync()!;
      const next = await client.authenticate(url.href);
      if (!active()) return;
      await this.save(next, client);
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
    let fields = new URLSearchParams(flow.fields);
    let candidate: Buffer | undefined;
    if (input.action === "credentials" && flow.stage === "credentials") {
      const username = input.username.trim();
      if (input.remember) candidate = this.vault.seal({ username, password: input.password, paused: false });
      fields = passwordFields(flow, username, input.password);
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
    if (input.action === "credentials" && next.stage !== "credentials") {
      // 手动换号必须先撤销旧授权。新凭据通过全部验证后才落盘。
      await this.forget();
      if (candidate) {
        this.pending = candidate;
        this.expiry = setTimeout(() => this.discardPending(), 10 * 60_000).unref();
      }
    }
    if (next.stage === "credentials") {
      this.discardPending();
      await this.vault.pause();
    }
    await this.save(next);
    if (next.stage === "saved" && this.pending) {
      const data = this.pending;
      this.discardPending();
      if (active()) await this.vault.save(data);
    }
    if (next.stage === "credentials") {
      throw new AuthError(flow.stage === "credentials" ? "账号或密码有误，请重新输入。" : "验证已过期，请重新登录。");
    }
    if (next.stage === "sms" && flow.stage === "sms") throw new AuthError("短信验证码有误，请重新输入。");
    if (next.stage === "device" && flow.stage === "device") throw new AuthError("设备确认未通过，请重试。");
  }
}
