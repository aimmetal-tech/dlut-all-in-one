export type Exchange = { question: string; answer: string };
export type ChatInput = { question: string; history: Exchange[] };

export type Citation = {
  number: number;
  title: string;
  date: string;
  href: string;
  snippet: string;
  files: { name: string; href: string }[];
};

export type ChatEvent =
  | { type: "status" | "delta" | "error"; text: string }
  | { type: "done"; sources: Citation[]; warning?: string };

export const questionLimit = 1000;
export const historyLimit = 6;
