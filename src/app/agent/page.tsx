import { modelConfig } from "@/lib/agent/model";
import { startNoticeSync } from "@/lib/notices/sync";
import Chat from "./chat";

export const metadata = { title: "智能助手" };
export const dynamic = "force-dynamic";

export default function AgentPage() {
  const available = !!modelConfig();
  if (available) startNoticeSync();
  return <Chat available={available} />;
}
