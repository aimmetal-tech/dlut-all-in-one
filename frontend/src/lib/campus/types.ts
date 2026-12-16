import type { components } from "../../api/schema";
type Schema = components["schemas"];

export const filters = {
  semester: "学期",
  campus: "校区",
  level: "培养层次",
  department: "开课单位",
  type: "课程类型",
  nature: "修读性质",
  weekday: "星期",
  period: "节次",
  language: "授课语言",
  exam: "考核方式",
  grade: "年级",
} as const;
export type FilterName = keyof typeof filters;

export const statusLabels = {
  PASSED: "通过", FAILED: "不通过", TAKING: "在读", UNREPAIRED: "未修",
};
export type CourseState = keyof typeof statusLabels;

export type StudentProfile = Schema["StudentProfile"];
export type Choice = Schema["Choice"];
export type Catalog = Schema["Catalog"];
export type Meeting = Schema["Meeting"];
export type Offering = Schema["Offering"];
export type CoursePage = Schema["CoursePage"];
export type PlanCourse = Schema["PlanCourse"];
export type Module = Schema["Module"];
export type Program = Schema["Program"];
export type TimetableCourse = Schema["TimetableCourse"];
export type ClassSession = Schema["ClassSession"];
export type Timetable = Schema["Timetable"];
export type Progress = Omit<Program,"modules">;
