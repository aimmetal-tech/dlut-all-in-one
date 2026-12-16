import { type NextRequest, NextResponse } from "next/server";
import { localHost, serverRead, type SiteUser } from "./api/server";
import { safeReturnPath } from "./lib/site/navigation";

export async function proxy(req: NextRequest) {
  const host = localHost(req.headers);
  if (!host) return new Response(null, { status: 403 });
  const url = req.nextUrl;
  const signIn = url.pathname === "/sign-in";
  let authenticated: SiteUser | null;
  try {
    authenticated = await serverRead<SiteUser>("site/session", req.headers);
  } catch {
    return new Response("工具箱服务暂不可用，请稍后重试。", {status:503,
      headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}});
  }
  if (authenticated && !signIn) return NextResponse.next();
  if (!authenticated && signIn) return NextResponse.next();
  const next = safeReturnPath(url.pathname + url.search);
  const location = signIn ? "/" : next === "/" ? "/sign-in" : "/sign-in?next=" + encodeURIComponent(next);
  return NextResponse.redirect(new URL(location, `http://${host}`), {
    status: 307, headers: { "Cache-Control": "private, no-store" },
  });
}

export const config = {
  matcher: ["/((?!api/|_next/|icon\\.svg$|campus\\.svg$|favicon\\.ico$).*)"],
};
