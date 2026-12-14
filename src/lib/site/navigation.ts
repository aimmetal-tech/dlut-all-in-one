import { noticeFromPath } from "../notices/feed.ts";

export const usernamePattern = /^[\p{Script=Han}a-zA-Z0-9_-]{3,32}$/u;
// 同一标签页复用频道，避免退出消息触发当前页的第二次跳转。
let channel: BroadcastChannel | undefined;
export function siteChannel() {
  return channel ??= new BroadcastChannel("dlut-site-session");
}

export function safeReturnPath(raw: string | null) {
  if (!raw || (!/^\/(?:account|agent|login|affairs|affairs-apps|doors|course-table|courses|program)?(?:[?#]|$)/.test(raw)
    && !noticeFromPath(raw.split(/[?#]/, 1)[0]))) return "/";
  return raw;
}

export function notifySiteChange() {
  siteChannel().postMessage(null);
}

export const siteFetch: typeof fetch = async (input, init) => {
  // 若后台标签错过换号广播，阻止旧页面以新账号的 Cookie 提交操作。
  const headers = new Headers(init?.headers);
  const user = document.body.dataset.siteUser;
  if (user) headers.set("X-Site-User", user);
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401 && response.headers.get("X-Site-Session") === "expired") {
    window.location.replace("/sign-in?next=" + encodeURIComponent(location.pathname + location.search));
  }
  return response;
};
