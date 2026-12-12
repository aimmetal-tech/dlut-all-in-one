import { modelConfig } from "@/lib/agent/model";
import Chat from "./chat";

export const metadata = { title: "智能助手" };
export const dynamic = "force-dynamic";

export default function AgentPage() {
  return <Chat available={!!modelConfig()} />;
}
