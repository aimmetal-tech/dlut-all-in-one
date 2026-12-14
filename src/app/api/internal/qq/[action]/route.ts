import { handleQQ } from "@/lib/agent/proactive/qq";

export async function POST(req: Request, { params }: { params: Promise<{ action: string }> }) {
  return handleQQ(req, (await params).action);
}
