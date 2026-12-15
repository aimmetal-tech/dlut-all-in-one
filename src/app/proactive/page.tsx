import { modelConfig } from "@/lib/agent/model";
import { startNoticeSync } from "@/lib/notices/sync";
import AssistantInbox from "./assistant-inbox";

export const metadata = {title:"主动助手"};
export const dynamic = "force-dynamic";

export default function Page() {
  if (modelConfig()) startNoticeSync();
  return <AssistantInbox />;
}
