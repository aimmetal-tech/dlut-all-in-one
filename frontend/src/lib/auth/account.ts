import { decode, authRequired, type Result } from "../../api/response.ts";
import { Code } from "../../api/codes.ts";
import type { StudentProfile } from "../campus/types.ts";
import type { AuthStatus } from "./types.ts";

export const accountChannel = "dlut-account-change";

export type AccountState = {
  status: AuthStatus | null;
  version: string | null;
  profile: StudentProfile | null;
  loading: boolean;
};

export const initialAccount: AccountState = { status: null, version: null, profile: null, loading: true };

function notifyAccountChange() {
  const channel = new BroadcastChannel(accountChannel);
  channel.postMessage("sync");
  channel.close();
}

async function restoreLogin(request: typeof fetch, signal: AbortSignal, version: string) {
  const response = await decode<AuthStatus>(await request("/api/v1/school/session/restore", {
    method: "POST", signal, cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version }),
  }));
  if (!response.data?.stage) throw new Error("暂时无法恢复大工登录。");
  const status: AuthStatus = response.ok ? response.data : {...response.data,error:response.errmsg};
  if (status.error && status.stage === "saved" && !status.relogin) throw new Error(status.error);
  const current = response.headers.get("X-Account-Version");
  if (status.stage !== "saved" || current !== version) notifyAccountChange();
  return { status, version: current };
}

// 只用于读取。写入和设备操作不经过此路径。
export async function readSchool<T>(request: typeof fetch, url: string, signal: AbortSignal, headers?: HeadersInit): Promise<Result<T>> {
  const options = { cache: "no-store", signal, headers } as const;
  const response = await decode<T>(await request(url, options));
  const failed = response.headers.get("X-School-Recover");
  if (signal.aborted || response.errcode !== Code.SCHOOL_RECOVER || !failed) return response;
  const { status } = await restoreLogin(request, signal, failed);
  if (status.stage !== "saved" || status.relogin) {
    return {...response,errcode:Code.SCHOOL_EXPIRED,errmsg:status.error ?? "请继续完成大工登录验证。"};
  }
  return decode<T>(await request(url, options));
}

// 先确认本机登录版本，再读取档案。同一版本重查时继续显示上次的成功结果。
export async function refreshAccount(
  signal: AbortSignal,
  update: (change: (previous: AccountState) => AccountState) => void,
  request = fetch,
  canRestore = true,
) {
  const options = { signal, cache: "no-store" } as const;
  try {
    const auth = await decode<AuthStatus & {profile?:StudentProfile}>(await request("/api/v1/school/session", options));
    if (signal.aborted) return;
    const initialVersion = auth.headers.get("X-Account-Version");
    const denied = auth.errcode === Code.SITE_EXPIRED || auth.errcode === Code.FORBIDDEN;
    if (denied || (!auth.ok && !initialVersion)) {
      update(previous => ({ ...(denied ? initialAccount : previous), loading: false }));
      return;
    }
    // 续期暂时失败时，服务端仍会返回保留下来的登录版本和已核实的档案。
    const { profile: known, ...current } = auth.data;
    if (!auth.ok) current.error=auth.errmsg;
    if (signal.aborted) return;
    if (current.stage !== "saved" || current.relogin || !initialVersion) {
      update(() => ({ ...initialAccount, status: current, loading: false }));
      return;
    }
    update(previous => {
      const profile = known ?? (previous.version === initialVersion ? previous.profile : null);
      return { status: current, version: initialVersion, profile, loading: !profile };
    });

    let status = current;
    let version: string | null = initialVersion;
    // 认证服务暂时不可用时，用真实教务读取检查当前连接，避免把缓存当作验证结果。
    let response = await decode<StudentProfile>(await request("/api/v1/campus/profile", auth.errcode === Code.SCHOOL_UNAVAILABLE
      ? { ...options, headers: { "X-Campus-Refresh": "1" } } : options));
    const failed = response.headers.get("X-School-Recover");
    if (canRestore && !signal.aborted && response.errcode === Code.SCHOOL_RECOVER && failed) {
      update(previous => ({ ...previous, profile: null, loading: true }));
      ({ status, version } = await restoreLogin(request, signal, failed));
      if (signal.aborted) return;
      const restored = status.stage === "saved" && !status.relogin;
      update(() => ({ ...initialAccount, status, version, loading: restored }));
      if (!restored) return;
      response = await decode<StudentProfile>(await request("/api/v1/campus/profile", options));
    }
    if (signal.aborted) return;
    if (!response.ok) {
      const denied = authRequired(response.errcode) || response.errcode===Code.SITE_EXPIRED || response.errcode===Code.FORBIDDEN || response.errcode===Code.CAMPUS_DENIED;
      update(previous => ({ ...previous, profile: denied ? null : previous.profile, loading: false }));
      return;
    }
    if (response.headers.get("X-Account-Version") !== version) {
      update(() => ({ ...initialAccount, loading: false }));
      return;
    }
    const profile = response.data;
    if (!signal.aborted) update(() => ({ status, version, profile, loading: false }));
  } catch {
    // 网络失败不等同于退出。首次失败则结束骨架屏，保留账号管理入口。
    if (!signal.aborted) update(previous => ({ ...previous, loading: false }));
  }
}
