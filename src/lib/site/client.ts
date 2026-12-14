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
  const response = await request(`/api/site/${mode}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) return result.error || "操作失败，请重试。";
}
