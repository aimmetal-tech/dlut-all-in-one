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

// 先确认本机登录版本，再读取档案。同一版本重查时继续显示上次的成功结果。
export async function refreshAccount(
  signal: AbortSignal,
  update: (change: (previous: AccountState) => AccountState) => void,
  request = fetch,
) {
  const options = { signal, cache: "no-store" } as const;
  try {
    const auth = await request("/api/auth", options);
    if (signal.aborted) return;
    if (!auth.ok) {
      update(previous => ({ ...([401, 403].includes(auth.status) ? initialAccount : previous), loading: false }));
      return;
    }
    const status: AuthStatus = await auth.json();
    if (signal.aborted) return;
    if (status.stage !== "saved") {
      update(() => ({ ...initialAccount, status, loading: false }));
      return;
    }
    const version = auth.headers.get("X-Account-Version");
    update(previous => previous.status?.stage === "saved" && previous.version === version
      ? previous
      : { ...initialAccount, status, version });

    const response = await request("/api/campus/profile", options);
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
