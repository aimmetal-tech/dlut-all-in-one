import { handleSite } from "@/lib/site/http";

export const runtime = "nodejs";

async function handle(req: Request, { params }: { params: Promise<{ action: string }> }) {
  return handleSite(req, (await params).action);
}

export { handle as GET, handle as POST, handle as DELETE };
