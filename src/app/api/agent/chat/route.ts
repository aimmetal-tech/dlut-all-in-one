import { handleChat } from "@/lib/agent/http";

function handle(req: Request) {
  return handleChat(req);
}

export { handle as GET, handle as POST, handle as DELETE };
