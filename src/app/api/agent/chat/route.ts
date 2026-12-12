import { handleChat } from "@/lib/agent/http";

export function POST(req: Request) {
  return handleChat(req);
}
