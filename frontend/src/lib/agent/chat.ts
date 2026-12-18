import type { components } from "../../api/schema";
export type Exchange = { question: string; answer: string };
export type Reference = { version?: number; key: string; number: number; title: string; date: string; files: string[] };
export type ChatInput = { question: string; history: { question: string; references: Reference[]; publicAnswer?: string }[]; pinned?: Reference; channel?: "web" };
export const toolLabels = {
  list_notices: "浏览最新通知", search_notices: "检索通知", read_notice: "阅读通知原文",
  get_student_profile: "核对教务档案", get_timetable: "查询课表",
  manage_follow: "管理关注", get_previous_answer: "读取上条公开回答",
  affairs_daily_services: "查看日常服务状态",
  affairs_region_lookup: "查询地区代码",
  affairs_leave_report_list: "查询离返校报备", affairs_leave_report_submit: "提交离返校报备", affairs_leave_report_back_school: "确认返校",
  affairs_leave_apply_list: "查询请假记录", affairs_leave_apply_submit: "提交请假申请", affairs_leave_apply_cancel: "撤回请假/销假/续假",
  affairs_leave_return_list: "查询待销假记录", affairs_leave_return_submit: "提交销假申请",
  affairs_leave_extend_list: "查询可续假记录", affairs_leave_extend_submit: "提交续假申请",
} as const;
export type AgentTool = keyof typeof toolLabels;
export type ToolStep = { tool: AgentTool; ms: number; count?: number; failed?: true };
export type CitationAnchor = { offset: number; numbers: number[] };
export type AnswerDetails = { sources: Citation[]; citationAnchors?: CitationAnchor[]; warning?: string; steps?: ToolStep[]; reusable?: true };
export type SavedTurn = Exchange & AnswerDetails;
export type Conversation = { revision: number; turns: SavedTurn[]; pendingInterrupt?: AgentInterrupt };
export type InterruptField = { name: string; label: string; value: unknown; editable: boolean };
export type AgentInterrupt = {
  id: string; kind: "auth" | "approval"; toolName: string; title: string; message: string;
  question?: string; steps?: ToolStep[]; retry?: boolean;
  payload: {
    service?: string; summary?: string; fields?: InterruptField[]; dryRun?: boolean;
    metadata?: { href?: string; reason?: string };
  };
};
export type ResumeInput = { interruptId: string; kind: AgentInterrupt["kind"]; action: "approve" | "edit" | "reject" | "retry" | "cancel"; data?: Record<string, unknown> };
export type ConversationSummary = components["schemas"]["Summary"];

export type Citation = {
  version?: number;
  number: number;
  title: string;
  date: string;
  href: string;
  snippet: string;
  files: { name: string; href: string }[];
};

type MessageEvent = { type: "status" | "delta" | "error"; text: string };
type Done = { type: "done" } & AnswerDetails;
export type AnswerEvent = MessageEvent | { type: "step"; step: ToolStep } | Done;
export type ChatEvent = Exclude<AnswerEvent,Done> | (Done & { revision: number }) | { type: "conflict"; text: string } | { type: "interrupt"; interrupt: AgentInterrupt };

export const conflictMessage = "对话已在其他页面更新，本次操作未生效。";
export const questionLimit = 1000;
export const historyLimit = 6;

export function referenceNumber(text: string) {
  const match = text.trim().match(/第\s*([一二三四五六七八九十\d]+)\s*[条篇]|^(\d+)$/);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return;
  return Number(raw) || "一二三四五六七八九十".indexOf(raw) + 1;
}
