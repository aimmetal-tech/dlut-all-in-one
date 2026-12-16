export type Exchange = { question: string; answer: string };
export type Reference = { version?: number; key: string; number: number; title: string; date: string; files: string[] };
export type ChatInput = { question: string; history: { question: string; references: Reference[]; publicAnswer?: string }[]; pinned?: Reference; channel?: "web" | "qq" };
export const toolLabels = {
  list_notices: "浏览最新通知", search_notices: "检索通知", read_notice: "阅读通知原文",
  search_wiki: "查询规则库", get_student_profile: "核对教务档案", get_timetable: "查询课表",
  manage_follow: "管理关注", get_previous_answer: "读取上条公开回答",
} as const;
export type AgentTool = keyof typeof toolLabels;
export type ToolStep = { tool: AgentTool; ms: number; count?: number; failed?: true };
export type AnswerDetails = { sources: Citation[]; warning?: string; steps?: ToolStep[]; reusable?: true };
export type SavedTurn = Exchange & AnswerDetails;
export type Conversation = { revision: number; turns: SavedTurn[] };
export type ConversationSummary = { id: string; title: string; revision: number; updatedAt: number };

export type Citation = {
  version?: number;
  number: number;
  title: string;
  date: string;
  href: string;
  snippet: string;
  files: { name: string; href: string }[];
};

type MessageEvent = { type: "status" | "delta"; text: string } | { type: "error"; text: string; reason?:"timeout"|"inactive" };
type Done = { type: "done" } & AnswerDetails;
export type AnswerEvent = MessageEvent | { type: "step"; step: ToolStep } | Done;
export type ChatEvent = Exclude<AnswerEvent,Done> | (Done & { revision: number }) | { type: "conflict"; text: string };

export const conflictMessage = "对话已在其他页面更新，本次操作未生效。";
export const questionLimit = 1000;
export const historyLimit = 6;

export function referenceNumber(text: string) {
  const match = text.trim().match(/第\s*([一二三四五六七八九十\d]+)\s*[条篇]|^(\d+)$/);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return;
  return Number(raw) || "一二三四五六七八九十".indexOf(raw) + 1;
}
