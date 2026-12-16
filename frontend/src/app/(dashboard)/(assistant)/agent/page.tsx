import { serverData } from "@/api/server";
import Chat from "@/features/assistant/agent/chat";

export const metadata = { title: "智能助手" };
export const dynamic = "force-dynamic";

export default async function AgentPage() {
  const available = !!(await serverData<{available:boolean}>("agent/capabilities"))?.available;
  return <Chat available={available} />;
}
