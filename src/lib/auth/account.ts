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

export function notifyAccountChange() {
  const channel = new BroadcastChannel(accountChannel);
  channel.postMessage("sync");
  channel.close();
}

async function restoreLogin(request: typeof fetch, signal: AbortSignal, version?: string) {
  const response = await request("/api/auth", {
    method: "POST", signal, cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "restore", version }),
  });
  if (!response.ok && response.status !== 400) throw new Error("暂时无法恢复大工登录。");
  const status: AuthStatus = await response.json();
  if (status.error && status.stage === "saved") throw new Error(status.error);
  const current = response.headers.get("X-Account-Version");
  if (status.stage !== "saved" || current !== version) notifyAccountChange();
  return { status, version: current };
}

// 只用于读取。写入和设备操作不经过此路径。
export async function readSchool(request: typeof fetch, url: string, signal: AbortSignal, headers?: HeadersInit) {
  const options = { cache: "no-store", signal, headers } as const;
  const response = await request(url, options);
  const failed = response.headers.get("X-School-Recover");
  if (signal.aborted || response.status !== 401 || !failed) return response;
  const { status } = await restoreLogin(request, signal, failed === "missing" ? undefined : failed);
  if (status.stage !== "saved") {
    return Response.json({ error: status.error ?? "请继续完成大工登录验证。" }, { status: 401 });
  }
  return request(url, options);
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
    const auth = await request("/api/auth", options);
    if (signal.aborted) return;
    if (!auth.ok) {
      update(previous => ({ ...([401, 403].includes(auth.status) ? initialAccount : previous), loading: false }));
      return;
    }
    let status: AuthStatus = await auth.json();
    let version = auth.headers.get("X-Account-Version");
    if (signal.aborted) return;
    if (canRestore && status.autoLogin === "on" && ["idle", "expired", "credentials"].includes(status.stage)) {
      // 学校断网时也能在账号页撤销已保存的凭据，不能继续显示已过期账号的档案。
      const localStatus = status;
      update(() => ({ ...initialAccount, status: localStatus }));
      ({ status, version } = await restoreLogin(request, signal));
      canRestore = false;
    }
    if (signal.aborted) return;
    if (status.stage !== "saved") {
      update(() => ({ ...initialAccount, status, loading: false }));
      return;
    }
    update(previous => previous.status?.stage === "saved" && previous.version === version
      ? { ...previous, status }
      : { ...initialAccount, status, version });

    let response = await request("/api/campus/profile", options);
    const failed = response.headers.get("X-School-Recover");
    if (canRestore && !signal.aborted && response.status === 401 && failed) {
      ({ status, version } = await restoreLogin(request, signal, failed === "missing" ? undefined : failed));
      if (signal.aborted) return;
      update(() => ({ ...initialAccount, status, version, loading: status.stage === "saved" }));
      if (status.stage !== "saved") return;
      response = await request("/api/campus/profile", options);
    }
    if (signal.aborted) return;
    if (!response.ok) {
      const denied = response.status === 401 || response.status === 403;
      update(previous => ({ ...previous, profile: denied ? null : previous.profile, loading: false }));
      return;
    }
    if (response.headers.get("X-Account-Version") !== version) {
      update(() => ({ ...initialAccount, loading: false }));
      return;
    }
    const profile: StudentProfile = await response.json();
    if (!signal.aborted) update(() => ({ status, version, profile, loading: false }));
  } catch {
    // 网络失败不等同于退出。首次失败则结束骨架屏，保留账号管理入口。
    if (!signal.aborted) update(previous => ({ ...previous, loading: false }));
  }
}
