import { type NextRequest, NextResponse } from "next/server";
import { localHost } from "./lib/auth/http";
import { siteCookie } from "./lib/site/http";
import { safeReturnPath } from "./lib/site/navigation";
import { siteStore } from "./lib/site/store";

export async function proxy(req: NextRequest) {
  const host = localHost(req);
  if (!host) return new Response(null, { status: 403 });
  const url = req.nextUrl;
  const signIn = url.pathname === "/sign-in";
  const token = req.cookies.get(siteCookie(host))?.value;
  const authenticated = token && await siteStore().user(token);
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
