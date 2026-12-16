import type { Module, PlanCourse, Progress } from "./types.ts";

export type ProgramFilter = "all" | "missingRequired" | "TAKING" | "FAILED" | "outside";

function matches(course: PlanCourse, mode: ProgramFilter) {
  if (mode === "outside") return course.outsidePlan === true;
  if (mode === "missingRequired") return course.required && course.state === "UNREPAIRED";
  return mode === "all" || course.state === mode;
}

export function selectModules(modules: Module[], mode: ProgramFilter, query: string): Module[] {
  const search = query.trim().toLowerCase();
  return modules.flatMap(module => {
    const text = module.name.toLowerCase().includes(search) ? "" : search;
    const courses = module.courses.filter(c => matches(c, mode) && (c.code + c.name).toLowerCase().includes(text));
    const children = selectModules(module.children, mode, text);
    return courses.length || children.length || (mode === "all" && !text) ? [{ ...module, courses, children }] : [];
  });
}

export function creditProgress(data: Progress) {
  const earned = data.credited ?? (data.earned + (data.outsideEarned ?? 0));
  const percent = data.required ? Math.min(100, earned / data.required * 100) : 0;
  return { earned, percent };
}
