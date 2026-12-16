import type { components } from "../../api/schema";
import { decode } from "../../api/response.ts";
import { siteFetch } from "./navigation.ts";
import { hasInvite, inviteRequired, registrationPasswordError, usernameError } from "./credentials.ts";

export async function signIn(mode: "login" | "register", form: FormData, request = fetch): Promise<string | undefined> {
  const username = String(form.get("username")).trim();
  const password = String(form.get("password"));
  const invite = form.get("invite");
  const invalid = usernameError(username);
  if (invalid) return invalid;
  const input: { username: string; password: string; invite?: string } = { username, password };
  if (mode === "register") {
    if (!hasInvite(invite)) return inviteRequired;
    const issue = registrationPasswordError(password);
    if (issue) return issue;
    if (form.get("confirm") !== password) return "两次输入的密码不一致。";
    input.invite = invite.trim();
  }
  const response = await request(mode === "login" ? "/api/v1/site/session" : "/api/v1/site/registrations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const result = await decode<null>(response);
  if (!result.ok) return result.errmsg || "操作失败，请重试。";
}

export async function signOut() {
  const response = await siteFetch("/api/v1/site/session", { method: "DELETE" });
  if (!(await decode(response)).ok) throw new Error("退出失败");
}

export type Invite = components["schemas"]["Invite"];

export type InviteAction = "list" | "issue" | "revoke";

export async function updateInvites(
  action: InviteAction, id?: string, signal?: AbortSignal,
): Promise<{ invites: Invite[]; code?: string } | { error: string }> {
  const method = { list: "GET", issue: "POST", revoke: "DELETE" }[action];
  const suffix = action === "revoke" ? "/" + encodeURIComponent(id!) : "";
  const response = await siteFetch("/api/v1/admin/invites"+suffix, {method,signal,cache:"no-store"});
  const result = await decode<{invites:Invite[];code?:string}>(response);
  return result.ok ? result.data : { error: result.errmsg };
}
