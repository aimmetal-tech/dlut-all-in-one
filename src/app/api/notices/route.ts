import { getNoticeArchive } from "@/lib/notices/server";

export async function GET() {
  return Response.json(await getNoticeArchive(), { headers: { "Cache-Control": "no-store" } });
}
