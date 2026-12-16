import {
  constants,
  createHmac,
  createPublicKey,
  publicEncrypt,
  randomInt,
  randomUUID,
} from "node:crypto";
import { Cookie, CookieJar } from "tough-cookie";
import { AuthError, AuthUnavailable } from "./errors.ts";

export const whistleEndpoint = "https://service.m.dlut.edu.cn/whistlenew/index.php";

const signKeyB64 =
  "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAK6MFlsZVUZkfIqXK34Yp9feL+RQBwc5SpFDV7UlTyTk+H/1dp6rQ+R8jtv4" +
  "JIODGZO4B0C/dVjSKdbiQKMGskcCAwEAAQ==";
const passwordPublicKey = createPublicKey({
  key: Buffer.from(
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC56WdUBaNlw4hSWqmccMHk/1u1L4KGch60ewyB0TdLD80hNfuoP8ddXv" +
      "+Ql5de5fmMrlHoX9+fSlCsO7J0/fcDl2GjpgpgBT1wdEPBis4sGmAGzAJ+prIJxjXVmpJFl3ldzqzqA2LGGS/nASPZP" +
      "/z9zhKDv1Z2BFj62RjNSgXIkQIDAQAB",
    "base64",
  ),
  format: "der",
  type: "spki",
});
const alnum = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const special = "~;<@#:>%^";

export type WhistleTicket = Record<string, unknown>;

export type WhistleLoginResult = {
  studentNumber: string;
  name?: string;
  skey: string;
  verify?: string;
  tgtinfo?: WhistleTicket[];
  pword?: string;
  identity?: string;
  userId?: string;
  expiresSkey?: number;
};

export type WhistleState = {
  result: WhistleLoginResult;
  skeySavedAt: number;
  tgtSavedAt: number;
};

export type WhistleSignerOptions = {
  wallClock?: () => number;
  monotonicClock?: () => number;
  nonceFactory?: () => string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function parseWhistleInt(value: unknown): number | undefined {
  if (typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!/^(?:-\d+|\d+)$/.test(text)) return undefined;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  const parsed = parseWhistleInt(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function mutateA(a: string): string {
  const chars = [...a];
  for (let index = 1; index < chars.length; index += 2) {
    chars[index] = signKeyB64[chars[index].charCodeAt(0) % 128];
  }
  return chars.join("");
}

function encodeForSign(value: string): string {
  return value.replaceAll("+", "%20").replaceAll("*", "%2A").replaceAll(".", "%2E");
}

function randomA(): string {
  const total = randomInt(7, 13);
  const specials = randomInt(1, total + 1);
  const chars: string[] = [];
  for (let index = 0; index < total - specials; index++) {
    chars.push(alnum[randomInt(alnum.length)]);
  }
  for (let index = 0; index < specials; index++) {
    chars.push(special[randomInt(special.length)]);
  }
  for (let index = chars.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [chars[index], chars[other]] = [chars[other], chars[index]];
  }
  return chars.join("");
}

export class WhistleSigner {
  private readonly wallClock: () => number;
  private readonly monotonicClock: () => number;
  private readonly nonceFactory: () => string;
  private serverTimestamp = 0;
  private systemClockTimestamp = 0;

  constructor(options: WhistleSignerOptions = {}) {
    // 微哨 timestamp 使用秒，monotonic 同样以秒为单位。
    this.wallClock = options.wallClock ?? (() => Date.now() / 1000);
    this.monotonicClock = options.monotonicClock ?? (() => performance.now() / 1000);
    this.nonceFactory = options.nonceFactory ?? (() => randomUUID().replaceAll("-", ""));
  }

  headers(rawParams: string): Record<string, string> {
    const nonce = this.nonceFactory();
    const now = Math.floor(this.wallClock());
    const elapsed = Math.floor(this.monotonicClock());
    const timestamp =
      this.serverTimestamp <= 0 || elapsed < this.systemClockTimestamp
        ? now
        : this.serverTimestamp + (elapsed - this.systemClockTimestamp);
    const localTimestamp =
      `${this.serverTimestamp}-${elapsed}-${this.systemClockTimestamp}-${now}-${timestamp}`;
    const a = randomA();
    const signInput = `${encodeForSign(rawParams)}&timestamp=${timestamp}&nonce=${nonce}`;
    const sign = createHmac("sha256", mutateA(a)).update(signInput).digest("hex");
    return {
      nonce,
      timestamp: String(timestamp),
      local_timestamp: localTimestamp,
      version: "0.1.0",
      a,
      sign,
    };
  }

  updateServerTime(payload: unknown): void {
    if (!isRecord(payload)) return;
    let millis: number | undefined;
    if (typeof payload.timestamp === "number") {
      millis = Number.isFinite(payload.timestamp) ? Math.trunc(payload.timestamp) : undefined;
    } else if (typeof payload.timestamp === "string" && /^[+-]?\d+$/.test(payload.timestamp.trim())) {
      millis = Number(payload.timestamp.trim());
    }
    if (millis === undefined || !Number.isFinite(millis) || millis <= 0) return;
    this.serverTimestamp = Math.floor(millis / 1000);
    this.systemClockTimestamp = Math.floor(this.monotonicClock());
  }
}

function encodeFormComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

// 与 Python urllib.parse.quote 一致：空格写作 %20，保留 ~，并转义 !'()*。
export function encodeWhistleParams(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${encodeFormComponent(key)}=${encodeFormComponent(value)}`)
    .join("&");
}

function encryptWhistlePassword(password: string): string {
  try {
    return publicEncrypt(
      { key: passwordPublicKey, padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(password, "utf8"),
    ).toString("base64");
  } catch {
    throw new AuthError("passwordLength");
  }
}

function loginFields(studentNumber: string, clientId: string, password: string, code = ""): Record<string, string> {
  return {
    m: "user",
    a: "userLoginCas",
    school: "dlut",
    student_number: studentNumber,
    password: encryptWhistlePassword(password),
    client_id: clientId,
    device_type: "android",
    app_version: "3.3.12",
    uid: "0",
    platform: "android",
    city_id: "10",
    equipment_type: "phone",
    os_version: "",
    phone_type: "",
    stu_identity: "",
    verfiy_image_code: code,
    identity: "",
  };
}

function captchaFields(studentNumber: string): Record<string, string> {
  return {
    verfiy_image_code: "",
    type: "1",
    student_number: studentNumber,
    school: "dlut",
    device_type: "android",
    uid: "0",
    platform: "android",
    city_id: "10",
  };
}

async function whistleRequest(
  request: typeof fetch,
  signer: WhistleSigner,
  options: {
    url: string;
    jar?: CookieJar;
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<Record<string, unknown>> {
  const headers = new Headers(options.headers);
  if (options.jar) {
    const cookies = options.jar.getCookieStringSync(options.url);
    if (cookies) headers.set("Cookie", cookies);
  }
  const response = await request(options.url, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });
  if (options.jar) {
    for (const raw of response.headers.getSetCookie()) {
      options.jar.setCookieSync(raw, options.url, { ignoreError: true });
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const detail = `微哨请求失败（HTTP ${response.status}）`;
    if (response.status >= 500) throw new AuthUnavailable("whistle", detail);
    throw new AuthError("whistle", detail);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AuthUnavailable("whistle", "微哨未返回有效 JSON");
  }
  if (!isRecord(payload)) throw new AuthUnavailable("whistle", "微哨响应不是 JSON 对象");
  signer.updateServerTime(payload);
  if (parseWhistleInt(payload.errcode) === 10001) throw new AuthError("whistleExpired");
  return payload;
}

async function whistleGet(
  request: typeof fetch,
  signer: WhistleSigner,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  jar?: CookieJar,
): Promise<Record<string, unknown>> {
  const encoded = encodeWhistleParams(fields);
  return whistleRequest(request, signer, {
    url: `${whistleEndpoint}?${encoded}`,
    headers: { ...signer.headers(encoded), ...headers },
    jar,
  });
}

async function whistlePost(
  request: typeof fetch,
  signer: WhistleSigner,
  fields: Record<string, string>,
  jar?: CookieJar,
): Promise<Record<string, unknown>> {
  const encoded = encodeWhistleParams(fields);
  return whistleRequest(request, signer, {
    url: `${whistleEndpoint}?m=user&a=checkVerifyImageCode`,
    method: "POST",
    headers: {
      ...signer.headers(encoded),
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Accept: "application/json",
    },
    body: encoded,
    jar,
  });
}

export function decodeWhistleCaptcha(image: unknown): Uint8Array<ArrayBuffer> {
  if (typeof image !== "string" || !image) throw new AuthUnavailable("captchaImage", "未收到验证码图片");
  const payload = image.split(",").at(-1)?.replace(/\s+/g, "") ?? "";
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    throw new AuthUnavailable("captchaImage", "验证码图片编码无效");
  }
  const raw = Buffer.from(payload, "base64");
  if (!raw.length) throw new AuthUnavailable("captchaImage", "验证码图片为空");
  const bytes = new Uint8Array(raw.length);
  bytes.set(raw);
  return bytes;
}

function parseLoginResult(data: Record<string, unknown>, studentNumber: string): WhistleLoginResult {
  const info = Object.hasOwn(data, "my_info") ? data.my_info : data;
  if (!isRecord(info)) throw new AuthUnavailable("whistle", "登录响应中的用户信息格式无效");
  const skey = nonEmptyString(info.skey);
  if (!skey) throw new AuthUnavailable("whistle", "登录响应缺少 skey");
  let tgtinfo: WhistleTicket[] | undefined;
  const rawTickets = data.tgtinfo;
  if (rawTickets !== undefined && rawTickets !== null) {
    if (!Array.isArray(rawTickets) || !rawTickets.every(isRecord)) {
      throw new AuthUnavailable("whistle", "登录响应中的 tgtinfo 格式无效");
    }
    tgtinfo = rawTickets;
  }
  const expires = parseNonNegativeInt(data.expires_skey || info.expires_skey);
  const userId = info.user_id !== undefined && info.user_id !== null ? String(info.user_id) : undefined;
  return {
    studentNumber: nonEmptyString(info.student_number) ?? studentNumber,
    name: nonEmptyString(info.name),
    skey,
    verify: nonEmptyString(data.verify) ?? nonEmptyString(info.verify),
    tgtinfo,
    pword: nonEmptyString(data.pword) ?? nonEmptyString(info.pword),
    identity: nonEmptyString(info.identity),
    userId,
    expiresSkey: expires,
  };
}

function responseStatus(payload: Record<string, unknown>): string {
  const value = Object.hasOwn(payload, "errcode")
    ? payload.errcode
    : Object.hasOwn(payload, "status") ? payload.status : "";
  return String(value);
}

export type WhistleLoginOutcome =
  | { kind: "success"; result: WhistleLoginResult }
  | { kind: "captcha" };

// 保留当前登录尝试的加密字段和验证码会话 Cookie，仅存在于内存中。
export class WhistleLogin {
  private readonly request: typeof fetch;
  private readonly signer: WhistleSigner;
  private readonly studentNumber: string;
  private readonly jar = new CookieJar();
  private readonly fields: Record<string, string>;
  private captchaBytes?: Uint8Array<ArrayBuffer>;

  constructor(
    request: typeof fetch,
    signer: WhistleSigner,
    studentNumber: string,
    clientId: string,
    password: string,
  ) {
    if (!studentNumber.trim() || !password.trim() || !clientId.trim()) {
      throw new AuthError("missingCredentials", "学号、密码和客户端标识不能为空");
    }
    this.request = request;
    this.signer = signer;
    this.studentNumber = studentNumber.trim();
    this.fields = loginFields(this.studentNumber, clientId, password, "");
  }

  get captcha(): Uint8Array<ArrayBuffer> | undefined {
    return this.captchaBytes;
  }

  start() {
    return this.step();
  }

  submitCaptcha(code: string) {
    this.fields.verfiy_image_code = code;
    return this.step();
  }

  async refreshCaptcha(): Promise<Uint8Array<ArrayBuffer>> {
    this.fields.verfiy_image_code = "";
    const image = await this.fetchCaptchaImage();
    this.captchaBytes = decodeWhistleCaptcha(image);
    return this.captchaBytes;
  }

  private async step(): Promise<WhistleLoginOutcome> {
    const payload = await whistleGet(
      this.request,
      this.signer,
      this.fields,
      { Accept: "application/json" },
      this.jar,
    );
    const status = responseStatus(payload);
    const data = payload.data;
    if (status === "0") {
      if (!isRecord(data)) throw new AuthUnavailable("whistle", "登录响应缺少 data");
      return { kind: "success", result: parseLoginResult(data, this.studentNumber) };
    }
    if (status === "60061") {
      let image = isRecord(data) ? data.image : undefined;
      if (!image) image = await this.fetchCaptchaImage();
      this.captchaBytes = decodeWhistleCaptcha(image);
      this.fields.verfiy_image_code = "";
      return { kind: "captcha" };
    }
    if (status === "94003") throw new AuthError("credentials", "学号或密码错误（94003）");
    if (!/^\d+$/.test(status)) throw new AuthUnavailable("whistle", "登录响应缺少有效的业务码");
    throw new AuthError("whistle");
  }

  private async fetchCaptchaImage(): Promise<unknown> {
    const payload = await whistlePost(
      this.request,
      this.signer,
      captchaFields(this.studentNumber),
      this.jar,
    );
    return isRecord(payload.data) ? payload.data.image : undefined;
  }
}

export type WhistleSessionOptions = {
  request?: typeof fetch;
  signer?: WhistleSigner;
  clock?: () => number;
  skeySavedAt?: number;
  tgtSavedAt?: number;
};

export class WhistleSession {
  private current: WhistleLoginResult;
  private readonly request: typeof fetch;
  private readonly signer: WhistleSigner;
  private readonly clock: () => number;
  private skeySaved: number;
  private tgtSaved: number;

  constructor(result: WhistleLoginResult, options: WhistleSessionOptions = {}) {
    this.current = result;
    this.request = options.request ?? fetch;
    this.signer = options.signer ?? new WhistleSigner();
    this.clock = options.clock ?? Date.now;
    const now = this.nowMs();
    this.skeySaved = options.skeySavedAt !== undefined
      ? Math.trunc(options.skeySavedAt)
      : result.skey.trim() ? now : 0;
    this.tgtSaved = options.tgtSavedAt !== undefined
      ? Math.trunc(options.tgtSavedAt)
      : result.tgtinfo?.length ? now : 0;
  }

  get result(): WhistleLoginResult {
    return this.current;
  }

  get skeySavedAt(): number {
    return this.skeySaved;
  }

  get tgtSavedAt(): number {
    return this.tgtSaved;
  }

  get state(): WhistleState {
    return { result: this.current, skeySavedAt: this.skeySaved, tgtSavedAt: this.tgtSaved };
  }

  get skeyRefreshDue(): boolean {
    if (!this.current.skey.trim()) return false;
    if (this.skeySaved <= 0) return true;
    const expires = positiveInt(this.current.expiresSkey) ?? 7;
    const halfLifeMs = Math.floor(expires * 3600 * 1000 / 2);
    return this.nowMs() - this.skeySaved >= halfLifeMs;
  }

  get casRefreshDue(): boolean {
    if (!this.current.tgtinfo?.length || this.tgtSaved <= 0) return true;
    const first = this.current.tgtinfo[0];
    let expires = 28800;
    if (isRecord(first)) {
      const parsed = parseWhistleInt(first.expires);
      if (parsed !== undefined) expires = parsed;
    }
    const ageSeconds = Math.floor((this.nowMs() - this.tgtSaved) / 1000);
    return ageSeconds > Math.floor(expires / 2);
  }

  async refreshSkey(): Promise<WhistleLoginResult> {
    if (!this.current.skey.trim()) throw new AuthError("reauthenticate", "缺少可刷新的 skey");
    const params: Record<string, string> = { m: "statistics", a: "getSkeyInfo" };
    Object.assign(params, this.commonParams());
    const payload = await whistleGet(this.request, this.signer, params, {
      Accept: "application/json, text/plain, */*",
      Cookie: `whistlekey=${this.current.skey}`,
    });
    const data = payload.data;
    const skey = isRecord(data) ? data.skey : undefined;
    const ret = parseWhistleInt(payload.ret);
    if (ret !== 0 || typeof skey !== "string" || !skey.trim()) {
      throw new AuthError("verification", "skey 刷新失败");
    }
    const expires = isRecord(data) ? positiveInt(data.expires_skey) : undefined;
    this.current = {
      ...this.current,
      skey: skey.trim(),
      expiresSkey: expires ?? this.current.expiresSkey,
    };
    this.skeySaved = this.nowMs();
    return this.current;
  }

  async refreshCas(): Promise<WhistleLoginResult> {
    const current = this.current;
    if (!current.skey.trim()) throw new AuthError("reauthenticate", "缺少可用的 skey");
    if (!current.tgtinfo?.length) throw new AuthError("reauthenticate", "缺少 CAS 换票所需的 tgtinfo");
    if (!current.pword?.trim()) throw new AuthError("reauthenticate", "缺少 CAS 换票所需的 pword");
    if (!current.studentNumber.trim()) throw new AuthError("reauthenticate", "缺少 CAS 换票所需的学号");

    const params: Record<string, string> = {
      m: "user",
      a: "checkCasService",
      tgtinfo: JSON.stringify(current.tgtinfo),
      pword: current.pword,
      student_number: current.studentNumber,
    };
    for (const [key, value] of Object.entries(this.commonParams())) {
      if (!(key in params)) params[key] = value;
    }
    const payload = await whistleGet(this.request, this.signer, params, {
      Accept: "application/json, text/plain, */*",
      Cookie: `whistlekey=${current.skey}`,
    });
    const data = payload.data;
    const ret = parseWhistleInt(payload.ret);
    const code = isRecord(data) ? parseWhistleInt(data.code) : undefined;
    const tickets = isRecord(data) ? data.tgtinfo : undefined;
    if (
      ret !== 0 || code === 401 || !Array.isArray(tickets) || !tickets.length ||
      !tickets.every(isRecord)
    ) {
      throw new AuthError(code === 401 ? "reauthenticate" : "verification", "CAS 换票失败");
    }
    const newPword = isRecord(data) ? nonEmptyString(data.pword) : undefined;
    this.current = {
      ...current,
      tgtinfo: tickets,
      pword: newPword ?? current.pword,
    };
    this.tgtSaved = this.nowMs();
    return this.current;
  }

  async ensureSkey(): Promise<boolean> {
    if (!this.current.skey.trim()) return false;
    if (!this.skeyRefreshDue) return true;
    try {
      await this.refreshSkey();
      return true;
    } catch {
      return false;
    }
  }

  async ensureCas(force = false): Promise<boolean> {
    if (!this.current.skey.trim()) return false;
    if (!force && !this.casRefreshDue) return true;
    try {
      await this.refreshCas();
      return true;
    } catch {
      return false;
    }
  }

  private nowMs(): number {
    return Math.trunc(this.clock());
  }

  private commonParams(): Record<string, string> {
    const result = this.current;
    const params: Record<string, string> = {
      school: "dlut",
      device_type: "android",
      platform: "android",
      uid: result.userId || "0",
      city_id: "10",
      app_version: "3.3.12",
      equipment_type: "phone",
      os_version: "",
      phone_type: "",
      stu_identity: "",
    };
    if (result.studentNumber.trim()) params.student_number = result.studentNumber;
    if (result.identity?.trim()) params.identity = result.identity;
    if (result.verify?.trim()) params.verify = result.verify;
    return params;
  }
}

export function canRefreshWhistleCas(result: WhistleLoginResult): boolean {
  return Boolean(
    result.skey.trim() && result.tgtinfo?.length && result.pword?.trim() &&
    result.studentNumber.trim(),
  );
}

// 返回下一次需要检查微哨会话的本地时间。CAS 换票按第一张票半个有效期判断。
export function whistleNextRefresh(
  result: WhistleLoginResult,
  skeySavedAt: number,
  tgtSavedAt: number,
  includeCas = true,
): number | undefined {
  let next = Infinity;
  if (result.skey.trim()) {
    const expires = positiveInt(result.expiresSkey) ?? 7;
    const halfLifeMs = Math.floor(expires * 3600 * 1000 / 2);
    next = Math.min(next, skeySavedAt > 0 ? skeySavedAt + halfLifeMs : 0);
  }
  if (includeCas) {
    if (result.tgtinfo?.length) {
      const first = result.tgtinfo[0];
      let expires = 28800;
      if (isRecord(first)) {
        const parsed = parseWhistleInt(first.expires);
        if (parsed !== undefined) expires = parsed;
      }
      const halfSeconds = Math.floor(expires / 2);
      next = Math.min(next, tgtSavedAt > 0 ? tgtSavedAt + (halfSeconds + 1) * 1000 : 0);
    } else {
      next = Math.min(next, 0);
    }
  }
  return Number.isFinite(next) ? next : undefined;
}

export function parseWhistleState(value: unknown): WhistleState | undefined {
  if (!isRecord(value) || !isRecord(value.result)) return undefined;
  if (!Number.isFinite(value.skeySavedAt) || !Number.isFinite(value.tgtSavedAt)) return undefined;
  const raw = value.result;
  if (typeof raw.studentNumber !== "string" || !raw.studentNumber.trim()) return undefined;
  if (typeof raw.skey !== "string" || !raw.skey.trim()) return undefined;
  for (const key of ["name", "verify", "pword", "identity", "userId"] as const) {
    if (raw[key] !== undefined && raw[key] !== null && typeof raw[key] !== "string") return undefined;
  }
  let tgtinfo: WhistleTicket[] | undefined;
  if (raw.tgtinfo !== undefined && raw.tgtinfo !== null) {
    if (!Array.isArray(raw.tgtinfo) || !raw.tgtinfo.every(isRecord)) return undefined;
    tgtinfo = raw.tgtinfo;
  }
  let expiresSkey: number | undefined;
  if (raw.expiresSkey !== undefined && raw.expiresSkey !== null) {
    if (typeof raw.expiresSkey !== "number" || !Number.isSafeInteger(raw.expiresSkey)) return undefined;
    expiresSkey = raw.expiresSkey;
  }
  return {
    result: {
      studentNumber: raw.studentNumber,
      name: nonEmptyString(raw.name),
      skey: raw.skey,
      verify: nonEmptyString(raw.verify),
      tgtinfo,
      pword: nonEmptyString(raw.pword),
      identity: nonEmptyString(raw.identity),
      userId: typeof raw.userId === "string" ? raw.userId : undefined,
      expiresSkey,
    },
    skeySavedAt: Math.trunc(value.skeySavedAt as number),
    tgtSavedAt: Math.trunc(value.tgtSavedAt as number),
  };
}

// 按 i大工官方逻辑写入 tgtinfo 中的业务域 Cookie，仅用于服务端 CAS 与门户会话。
export function buildWhistleCookieJar(tickets: WhistleTicket[] | undefined, now = Date.now()): CookieJar {
  const jar = new CookieJar();
  for (const ticket of tickets ?? []) {
    if (!isRecord(ticket)) continue;
    const name = typeof ticket.name === "string" ? ticket.name.trim() : "";
    const value = typeof ticket.value === "string" ? ticket.value.trim() : "";
    if (!name || !value) continue;
    let domain = typeof ticket.domain === "string" ? ticket.domain.trim() : "";
    if (!domain) domain = ".dlut.edu.cn";
    if (!domain.startsWith(".")) domain = `.${domain}`;
    const host = domain.replace(/^\./, "");
    if (!/^[a-z0-9.-]+$/i.test(host)) continue;
    const expiresSeconds = positiveInt(ticket.expires) ?? 28800;
    const expires = new Date(now + expiresSeconds * 1000);
    if (!Number.isFinite(expires.getTime())) continue;
    try {
      const cookie = Cookie.parse(
        `${name}=${value}; Domain=${domain}; Path=/; Expires=${expires.toUTCString()}`,
      );
      if (cookie) jar.setCookieSync(cookie, `https://${host}/`, { ignoreError: true });
    } catch {
      // 单个业务域 Cookie 无效时不影响其余票据。
    }
  }
  return jar;
}
