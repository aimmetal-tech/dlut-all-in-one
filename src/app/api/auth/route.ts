import { schoolAccount } from "@/lib/auth/school";
import { siteAccess, siteUnauthorized } from "@/lib/site/http";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const access = await siteAccess(request);
  if (access instanceof Response) return access;
  return schoolAccount(access.user.id).auth(request, false, async () => await access.active() ? undefined : siteUnauthorized());
}

export { GET as POST, GET as DELETE };
