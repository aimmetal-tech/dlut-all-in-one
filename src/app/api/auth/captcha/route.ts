import { handleAuth } from "@/lib/auth/http";

export const runtime = "nodejs";

export function GET(request: Request) {
  return handleAuth(request, true);
}
