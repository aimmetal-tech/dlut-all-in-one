import { getNoticeArchive } from "@/lib/notices/server";
import { siteAccess } from "@/lib/site/http";

export async function GET(request: Request) {
  const access = await siteAccess(request);
  if (access instanceof Response) return access;
  return Response.json(await getNoticeArchive(), { headers: { "Cache-Control": "no-store" } });
}
