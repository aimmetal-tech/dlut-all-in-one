import { siteAccess } from "@/lib/site/http";
import { isOffCampus } from "@/lib/campus/network";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" };
  const access = await siteAccess(request);
  if (access instanceof Response) return access;
  return Response.json({ webvpn: await isOffCampus() }, { headers });
}
