import { decode, json } from "../../api/response.ts";
import { siteFetch } from "../site/navigation.ts";
import type { AuthAction, AuthStatus } from "./types.ts";

export async function requestAuth(action?: AuthAction | "logout"): Promise<AuthStatus> {
  const base = "/api/v1/school/session";
  const post = action && action !== "logout" ? action : undefined;
  const {action:step,...body} = post ?? {action:"start"};
  const suffix = step==="start" ? "" : step==="sendSMS" ? "/sms/requests" : "/"+step;
  const response=await siteFetch(base+suffix,json(post?"POST":action==="logout"?"DELETE":"GET",post?body:undefined));
  const result=await decode<AuthStatus|null>(response);
  if (result.ok && result.data) return result.data;
  return {...(result.data ?? {stage:"idle"}),error:result.errmsg};
}

export function initialAction(status: AuthStatus): AuthAction | undefined {
  if (status.error || status.captcha || status.webCaptcha || ["saved", "sms", "device"].includes(status.stage)) return;
  return { action: "start" };
}

export function loginAction(stage: AuthStatus["stage"], data: FormData, captcha = false): AuthAction {
  if (stage === "credentials") {
    if (captcha) return { action: "captcha", code: String(data.get("captcha") ?? "") };
    const action: Extract<AuthAction, { action: "credentials" }> = {
      action: "credentials", username: String(data.get("username")), password: String(data.get("password")),
    };
    if (data.get("method") === "whistle") action.method = "whistle";
    else if (data.has("captcha")) action.code = String(data.get("captcha")).trim();
    return action;
  }
  if (stage === "sms") return { action: "sms", code: String(data.get("sms")) };
  if (stage === "device") return { action: "device", trust: data.has("trust") };
  return { action: "start" };
}
