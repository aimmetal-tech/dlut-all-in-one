import { permitted } from "@/lib/auth/http";
import { isOffCampus } from "@/lib/campus/network";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" };
  if (!permitted(request)) return new Response(null, { status: 403, headers });
  return Response.json({ webvpn: await isOffCampus() }, { headers });
}
