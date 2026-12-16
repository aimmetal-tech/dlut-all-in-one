const usernamePattern = /^[\p{Script=Han}a-zA-Z0-9_-]{3,32}$/u;
const minPasswordLength = 10;
export const maxPasswordLength = 128;
export const passwordHint = `${minPasswordLength}–${maxPasswordLength} 个字符`;
export const inviteRequired = "请输入邀请码。";

export function usernameError(username: string) {
  if (!usernamePattern.test(username)) return "用户名需为 3–32 位，可用中文、英文字母、数字、下划线或连字符。";
}

export function hasInvite(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

export function registrationPasswordError(password: string) {
  if (password.length < minPasswordLength || password.length > maxPasswordLength) return `密码需为 ${passwordHint}。`;
}
