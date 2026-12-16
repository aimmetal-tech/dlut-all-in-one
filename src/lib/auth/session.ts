import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CookieJar } from "tough-cookie";
import type { StudentProfile } from "../campus/types.ts";
import {
  CasClient, casTicketExpiry, login, service, type LoginFlow,
} from "./cas.ts";
import { AuthError, isWhistleExpired, whistleExpired } from "./errors.ts";
import { strEnc } from "./credentials.ts";
import type { AuthAction, AuthStatus } from "./types.ts";
import {
  buildWhistleCookieJar, canRefreshWhistleCas, parseWhistleState, whistleNextRefresh,
  WhistleLogin, WhistleSession, WhistleSigner,
  type WhistleLoginOutcome, type WhistleLoginResult, type WhistleState,
} from "./whistle.ts";

type RefreshTrigger = "due" | "unscheduled" | "missing_ticket" | "manual" | "restore";
type TicketExpiry = "extended" | "unchanged" | "shortened" | "unknown" | "missing";

type WhistleFlow = {
  stage: "saved";
  refreshAt?: number;
  method: "whistle";
  whistle: WhistleState;
  verifyExpired?: true;
};
type SessionFlow = LoginFlow | WhistleFlow;

function isWhistleFlow(flow: SessionFlow): flow is WhistleFlow {
  return flow.stage === "saved" && flow.method === "whistle";
}

function ticketExpiryChange(before: number | undefined, after: number | undefined): TicketExpiry {
  if (after === undefined) return "missing";
  if (before === undefined || before === Infinity || after === Infinity) return "unknown";
  if (after > before) return "extended";
  if (after < before) return "shortened";
  return "unchanged";
}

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
  private flow: SessionFlow = { stage: "idle" };
  private loaded = false;
  private queue = Promise.resolve();
  private attemptedAt = -Infinity;
  private profile?: StudentProfile;
  private request: typeof fetch;
  private resetProfile: () => void | Promise<void>;
  private readonly clientId: string;
  private readonly whistleSigner = new WhistleSigner();
  private whistlePending?: WhistleLogin;
  private whistle?: WhistleSession;

  constructor(
    file: string,
    request: typeof fetch,
    resetProfile: () => void | Promise<void> = () => {},
    options: { clientId?: string } = {},
  ) {
    this.resetProfile = resetProfile;
    this.file = file;
    this.request = request;
    this.cas = new CasClient(request);
    this.clientId = options.clientId ?? randomBytes(8).toString("hex");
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
      const parsed: unknown = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AuthError("damaged");
      }
      const { flow, cookies } = parsed as { flow?: unknown; cookies?: unknown };
      if (!flow || typeof flow !== "object" || Array.isArray(flow)) {
        throw new AuthError("damaged");
      }
      const record = flow as Record<string, unknown>;
      const refreshAt = record.refreshAt;
      if (!["sms", "device", "saved"].includes(record.stage as string) ||
          !cookies || typeof cookies !== "object" || Array.isArray(cookies) ||
          !Array.isArray((cookies as { cookies?: unknown }).cookies) ||
          (refreshAt !== undefined && (typeof refreshAt !== "number" || !Number.isFinite(refreshAt)))) {
        throw new AuthError("damaged");
      }
      if (record.method !== undefined && record.method !== "web" && record.method !== "whistle") {
        throw new AuthError("damaged");
      }
      if (record.method === "whistle") {
        if (record.stage !== "saved") throw new AuthError("damaged");
        const state = parseWhistleState(record.whistle);
        if (!state) throw new AuthError("damaged");
        this.whistle = new WhistleSession(state.result, {
          request: this.request,
          signer: this.whistleSigner,
          skeySavedAt: state.skeySavedAt,
          tgtSavedAt: state.tgtSavedAt,
        });
        record.whistle = state;
      }
      this.cas.jar = CookieJar.deserializeSync(cookies as Parameters<typeof CookieJar.deserializeSync>[0]);
      this.flow = record as unknown as SessionFlow;
    }
    this.loaded = true;
  }

  async restore(active?: () => boolean | Promise<boolean>) {
    if (!this.loaded) await this.load();
    const flow = this.flow;
    if (isWhistleFlow(flow)) {
      if (!this.whistle || !this.whistle.result.skey.trim()) {
        this.logRefresh("local", "expired", flow.refreshAt, 0);
        await this.clear();
        this.flow = { stage: "expired" };
      }
    } else if (["saved", "sms", "device"].includes(flow.stage) && !this.cas.hasCookies()) {
      if (flow.stage === "saved") this.logRefresh("local", "expired", flow.refreshAt, 0);
      await this.clear();
      this.flow = { stage: "expired" };
    }
    if (!active || this.flow.stage !== "saved" || performance.now() - this.attemptedAt < 10 * 60_000) return;
    const saved = this.flow;
    let trigger: RefreshTrigger | null;
    if (isWhistleFlow(saved)) {
      const canCas = canRefreshWhistleCas(this.whistle!.result);
      const missingTicket = casTicketExpiry(this.cas.jar) === undefined;
      trigger = missingTicket && canCas ? "missing_ticket" :
        saved.refreshAt === undefined ? "unscheduled" : Date.now() >= saved.refreshAt ? "due" : null;
    } else {
      trigger = this.cas.ticketExpiry() === undefined ? "missing_ticket" :
        saved.refreshAt === undefined ? "unscheduled" : Date.now() >= saved.refreshAt ? "due" : null;
    }
    if (trigger && await active()) await this.refresh(active, trigger);
  }

  status(): AuthStatus {
    if (this.whistlePending) return { stage: "credentials", captcha: true };
    if (isWhistleFlow(this.flow) && this.flow.verifyExpired) {
      return { stage: "saved", ...whistleExpired };
    }
    const { stage } = this.flow;
    const result: AuthStatus = { stage };
    if (this.flow.stage === "credentials" && this.flow.captcha) result.webCaptcha = true;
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
  schoolSession(active?: () => boolean | Promise<boolean>) {
    return this.runExclusive(async () => {
      await this.restore(active);
      return this.flow.stage === "saved" ? this.cas.jar : null;
    });
  }

  async clear() {
    await this.resetProfile();
    await rm(this.file, { force: true });
    this.attemptedAt = -Infinity;
    this.profile = undefined;
    this.flow = { stage: "idle" };
    this.whistlePending = undefined;
    this.whistle = undefined;
    this.cas.jar = new CookieJar();
    this.loaded = true;
  }

  private async save(flow: SessionFlow, jar = this.cas.jar) {
    if (flow.stage !== "saved" || this.flow.stage !== "saved") await this.resetProfile();
    if (flow.stage === "credentials") {
      if (this.flow.stage !== "idle" && this.flow.stage !== "credentials") {
        await rm(this.file, { force: true });
      }
    } else {
      const temp = `${this.file}.${process.pid}.tmp`;
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const cookies = jar.serializeSync();
        await writeFile(temp, JSON.stringify({ flow, cookies }), { mode: 0o600 });
        await rename(temp, this.file);
        // 重新认证或换票可能换了账号，不能再命中上一次登录的业务连接和缓存。
        if (flow.stage === "saved") {
          jar = CookieJar.deserializeSync(cookies!);
        }
      } finally {
        await rm(temp, { force: true });
      }
    }
    if (flow.stage !== "saved") this.profile = undefined;
    this.cas.jar = jar;
    this.flow = flow;
    if (isWhistleFlow(flow)) {
      this.whistle = new WhistleSession(flow.whistle.result, {
        request: this.request,
        signer: this.whistleSigner,
        skeySavedAt: flow.whistle.skeySavedAt,
        tgtSavedAt: flow.whistle.tgtSavedAt,
      });
    } else {
      this.whistle = undefined;
    }
  }

  async captcha() {
    if (this.whistlePending) return this.whistlePending.refreshCaptcha();
    if (this.flow.stage === "credentials") return this.cas.captcha(this.flow);
    if (this.flow.stage !== "sms") throw new AuthError("restart");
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
  private async refresh(active: () => boolean | Promise<boolean>, trigger: RefreshTrigger) {
    const previous = this.flow;
    const started = performance.now();
    const automatic = trigger !== "manual";
    this.attemptedAt = automatic ? started : -Infinity;
    if (isWhistleFlow(previous)) {
      await this.refreshWhistle(previous, active, trigger, started, automatic);
      return;
    }
    const client = new CasClient(this.request);
    client.jar = this.cas.jar.cloneSync()!;
    const before = client.ticketExpiry();
    let ticketExpiry: TicketExpiry | undefined;
    const url = new URL(login);
    url.searchParams.set("service", service);
    let result = "request_error";
    try {
      const next = await client.authenticate(url.href);
      if (!await active()) {
        result = "discarded";
        return;
      }
      if (previous.stage === "saved" && next.stage === "saved") {
        const after = client.ticketExpiry();
        ticketExpiry = ticketExpiryChange(before, after);
        // 提前验证通过不等于延期。没有延期证据时，不推迟原本即将到来的检查。
        if (ticketExpiry !== "extended" && previous.refreshAt !== undefined && previous.refreshAt > Date.now() &&
            next.refreshAt !== undefined && next.refreshAt > previous.refreshAt) {
          next.refreshAt = previous.refreshAt;
        }
      }
      result = "save_error";
      if (!automatic) await this.resetProfile();
      await this.save(next, client.jar);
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

  // 微哨会话按 skey 与首张 CAS 票据的半有效期检查，业务失效时强制 checkCasService。
  private async refreshWhistle(previous: WhistleFlow, active: () => boolean | Promise<boolean>, trigger: RefreshTrigger,
    started: number, automatic: boolean) {
    const current = this.whistle;
    if (!current) throw new AuthError("expired");
    const client = new WhistleSession(current.result, {
      request: this.request,
      signer: this.whistleSigner,
      skeySavedAt: current.skeySavedAt,
      tgtSavedAt: current.tgtSavedAt,
    });
    const before = casTicketExpiry(this.cas.jar);
    let ticketExpiry: TicketExpiry | undefined;
    let result = "request_error";
    let refreshedCas = false;
    try {
      const forced = trigger === "manual" || trigger === "restore" ||
        trigger === "missing_ticket" || trigger === "unscheduled";
      if (client.skeyRefreshDue) await client.refreshSkey();
      if (forced || (canRefreshWhistleCas(client.result) && client.casRefreshDue)) {
        await client.refreshCas();
        refreshedCas = true;
      }
      if (!await active()) {
        result = "discarded";
        return;
      }
      const state = client.state;
      const jar = refreshedCas
        ? buildWhistleCookieJar(state.result.tgtinfo)
        : this.cas.jar.cloneSync()!;
      ticketExpiry = ticketExpiryChange(before, casTicketExpiry(jar));
      let refreshAt = whistleNextRefresh(
        state.result, state.skeySavedAt, state.tgtSavedAt, canRefreshWhistleCas(state.result),
      );
      if (ticketExpiry !== "extended" && previous.refreshAt !== undefined && previous.refreshAt > Date.now() &&
          refreshAt !== undefined && refreshAt > previous.refreshAt) {
        refreshAt = previous.refreshAt;
      }
      result = "save_error";
      if (!automatic) await this.resetProfile();
      const next: WhistleFlow = { stage: "saved", method: "whistle", refreshAt, whistle: state };
      await this.save(next, jar);
      if (!automatic) this.profile = undefined;
      result = "success";
    } catch (error) {
      // 账号栏和登录页会分别查询状态，后一次读取受续期节流限制。
      if (error instanceof AuthError && error.feedback(true).relogin && await active()) {
        await this.resetProfile();
        if (isWhistleExpired(error)) previous.verifyExpired = true;
      }
      if (error instanceof AuthError) result = "cas_error";
      if (error instanceof Error && error.name === "TimeoutError") result = "timeout";
      throw error;
    } finally {
      this.logRefresh(trigger, result, previous.refreshAt, performance.now() - started, ticketExpiry);
    }
  }

  private async completeWhistleLogin(result: WhistleLoginResult) {
    this.whistlePending = undefined;
    const now = Date.now();
    const state: WhistleState = {
      result,
      skeySavedAt: result.skey.trim() ? now : 0,
      tgtSavedAt: result.tgtinfo?.length ? now : 0,
    };
    const refreshAt = whistleNextRefresh(
      result, state.skeySavedAt, state.tgtSavedAt, canRefreshWhistleCas(result),
    );
    const jar = buildWhistleCookieJar(result.tgtinfo, now);
    const flow: WhistleFlow = { stage: "saved", method: "whistle", refreshAt, whistle: state };
    await this.save(flow, jar);
  }

  async submit(input: AuthAction, active: () => boolean | Promise<boolean> = () => true) {
    const flow = this.flow;
    if (input.action === "cancel") {
      if (this.whistlePending) {
        await this.clear();
        return;
      }
      if (flow.stage !== "sms" && flow.stage !== "device") {
        throw new AuthError("changed");
      }
      await this.clear();
      return;
    }
    if (input.action === "start" || input.action === "restore") {
      if (this.whistlePending || flow.stage === "sms" || flow.stage === "device") return;
      if (input.action === "restore" && this.version !== input.version) return;
      await this.refresh(active, input.action === "restore" ? "restore" : "manual");
      if (flow.stage === "saved" && this.flow.stage === "credentials") {
        throw new AuthError("expired");
      }
      return;
    }

    if (input.action === "captcha") {
      const pending = this.whistlePending;
      if (!pending) throw new AuthError("restart");
      const code = input.code.trim();
      let outcome: WhistleLoginOutcome;
      try {
        outcome = await pending.submitCaptcha(code);
      } catch (error) {
        this.whistlePending = undefined;
        throw error;
      }
      if (outcome.kind === "captcha") throw new AuthError("captcha");
      if (!await active()) {
        await this.clear();
        return;
      }
      await this.completeWhistleLogin(outcome.result);
      return;
    }

    if (input.action === "credentials" && input.method === "whistle") {
      if (flow.stage === "saved") throw new AuthError("signedIn");
      if (flow.stage === "sms" || flow.stage === "device") {
        throw new AuthError("changed");
      }
      this.whistlePending = undefined;
      const username = input.username.trim();
      if (!username || !input.password.trim()) {
        throw new AuthError("missingCredentials");
      }
      const pending = new WhistleLogin(
        this.request, this.whistleSigner, username, this.clientId, input.password,
      );
      this.whistlePending = pending;
      let outcome: WhistleLoginOutcome;
      try {
        outcome = await pending.start();
      } catch (error) {
        this.whistlePending = undefined;
        throw error;
      }
      if (outcome.kind === "captcha") return;
      if (!await active()) {
        await this.clear();
        return;
      }
      await this.completeWhistleLogin(outcome.result);
      return;
    }

    if (input.action === "sendSMS" && flow.stage === "sms") {
      if (flow.resendAt > Date.now()) throw new AuthError("smsSent");
      await this.cas.sendSMS(flow, input.code.trim());
      await this.save({ ...flow, resendAt: Date.now() + 60000 });
      return;
    }

    if (flow.stage !== input.action || !("fields" in flow)) {
      throw new AuthError("changed");
    }
    let fields = new URLSearchParams(flow.fields);
    if (input.action === "credentials" && flow.stage === "credentials") {
      const code = input.code?.trim();
      if (flow.captcha && !code) throw new AuthError("webCaptchaRequired");
      if (code && !flow.captcha) throw new AuthError("changed");
      fields = passwordFields(flow, input.username.trim(), input.password);
      if (code) fields.set("code", code);
    } else if (input.action === "sms") {
      fields.set("PM1", input.code.trim());
    } else if (input.action === "device") {
      fields.set("check_user_device", String(input.trust));
    }
    const next = await this.cas.authenticate(flow.action, fields, flow.stage === "sms" ? flow.resendAt : 0);
    if (!await active()) {
      await this.clear();
      return;
    }
    await this.save(next);
    if (next.stage === "credentials") {
      if (flow.stage !== "credentials") throw new AuthError("restart");
      const firstChallenge = next.captcha && !flow.captcha;
      throw new AuthError(next.rejection ?? (firstChallenge ? "webCaptchaRequired" : "webRejected"));
    }
    if (next.stage === "sms" && flow.stage === "sms") throw new AuthError("sms");
    if (next.stage === "device" && flow.stage === "device") throw new AuthError("device");
  }
}
