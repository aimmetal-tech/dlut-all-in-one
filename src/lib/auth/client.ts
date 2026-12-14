import { siteFetch } from "../site/navigation.ts";
import type { AuthAction, AuthStatus } from "./types.ts";

export async function requestAuth(action?: AuthAction | "logout"): Promise<AuthStatus> {
  const post = action && action !== "logout";
  const response = await siteFetch("/api/auth", {
    method: post ? "POST" : action === "logout" ? "DELETE" : "GET",
    headers: post ? { "Content-Type": "application/json" } : undefined,
    body: post ? JSON.stringify(action) : undefined,
    cache: "no-store",
  });
  if (response.status === 403) throw new Error("请从本机工具箱进入登录页面。");
  if (!response.ok && post && action.action === "forget") throw new Error("无法删除凭据");
  return response.json();
}

export function initialAction(status: AuthStatus): AuthAction | undefined {
  if (status.error || ["saved", "sms", "device"].includes(status.stage)) return;
  return { action: status.autoLogin === "on" ? "restore" : "start" };
}

export function loginAction(stage: AuthStatus["stage"], data: FormData, remember: boolean): AuthAction {
  if (stage === "credentials") {
    return { action: "credentials", username: String(data.get("username")), password: String(data.get("password")), remember };
  }
  if (stage === "sms") return { action: "sms", code: String(data.get("sms")) };
  if (stage === "device") return { action: "device", trust: data.has("trust") };
  return { action: "start" };
}
