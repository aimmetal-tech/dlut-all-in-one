import AssistantInbox from "@/features/assistant/proactive/assistant-inbox";

export const metadata = {title:"主动助手"};
export const dynamic = "force-dynamic";

export default function Page() {
  return <AssistantInbox />;
}
