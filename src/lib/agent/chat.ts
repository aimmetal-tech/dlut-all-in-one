export type Exchange = { question: string; answer: string };
export type Reference = { key: string; number: number; title: string; date: string; files: string[] };
export type ChatInput = { question: string; history: { question: string; references: Reference[] }[]; pinned?: Reference };
export type SavedTurn = Exchange & { sources: Citation[]; warning?: string };
export type Conversation = { revision: number; turns: SavedTurn[] };

export type Citation = {
  number: number;
  title: string;
  date: string;
  href: string;
  snippet: string;
  files: { name: string; href: string }[];
};

type MessageEvent = { type: "status" | "delta" | "error"; text: string };
type Done = { type: "done"; sources: Citation[]; warning?: string };
export type AnswerEvent = MessageEvent | Done;
export type ChatEvent = MessageEvent | (Done & { revision: number }) | { type: "conflict"; text: string };

export const conflictMessage = "对话已在其他页面更新，本次操作未生效。";
export const questionLimit = 1000;
export const historyLimit = 6;
