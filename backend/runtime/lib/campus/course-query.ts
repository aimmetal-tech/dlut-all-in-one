import { filters } from "./types.ts";

export const keywordLimit = 120;
export const textFields = {
  name: "课程名称", code: "课程代码", classCode: "教学班代码", className: "教学班名称", room: "教室",
};
const creditFields = ["minCredits", "maxCredits"] as const;
export type CourseInput = keyof typeof textFields | typeof creditFields[number];
const queryKeys = [...Object.keys(filters), ...Object.keys(textFields), ...creditFields];

export function invalidCreditRange(min: string | null, max: string | null) {
  return !!min && !!max && Number(min) > Number(max);
}

export function courseQuery(values: Record<string, string>) {
  const query = new URLSearchParams();
  for (const name of queryKeys) {
    const value = values[name]?.trim();
    if (value) query.set(name, value);
  }
  return query;
}
