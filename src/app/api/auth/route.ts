import { handleAuth } from "@/lib/auth/http";
import { isOffCampus } from "@/lib/campus/network";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const result = await handleAuth(request);
  if (request.method !== "GET" || !result.ok) return result;
  return Response.json({ ...await result.json(), webvpn: await isOffCampus() }, { headers: result.headers });
}

export { GET as POST, GET as DELETE };
