import JSON5 from "json5";
import { cachedRead } from "./cache.ts";
import { CampusError, type SchoolConnection } from "./connection.ts";
import { statusLabels, type CourseState, type Module, type PlanCourse, type Program } from "./types.ts";

type Summary = {
  completionSummary: { passedCredits: number; takingCredits: number };
  requireInfo: { credits: number };
};
type RawCourse = {
  code: string; nameZh: string; credits: number; compulsory: boolean;
  finalResultType: { $name: CourseState }; terms: { $name: string }[];
};
type RawModule = Summary & {
  nameZh: string; finalResultType: { $name: CourseState };
  children: RawModule[]; courseList: RawCourse[];
};

function progress(item: Summary) {
  const earned = item.completionSummary?.passedCredits;
  const required = item.requireInfo?.credits;
  const taking = item.completionSummary?.takingCredits;
  if (![earned, required, taking].every(Number.isFinite)) {
    throw new CampusError("培养方案学分字段不完整，请查看教务原页。");
  }
  return { earned, required, taking };
}

function parseCourse(c: RawCourse, terms: Record<string, string>): PlanCourse {
  const state = c.finalResultType?.$name;
  if (!Object.hasOwn(statusLabels, state)) throw new CampusError("未识别教务课程的最终检查状态。");
  return {
    code: c.code, name: c.nameZh, credits: c.credits, required: c.compulsory,
    terms: c.terms.map(t => terms[t.$name] || t.$name), state,
  };
}

function parseModule(item: RawModule, terms: Record<string, string>): Module {
  return {
    name: item.nameZh, ...progress(item), passed: item.finalResultType.$name === "PASSED",
    courses: item.courseList.map(c => parseCourse(c, terms)),
    children: item.children.map(child => parseModule(child, terms)),
  };
}

const placements = [
  { code: "100000010080", root: "通识课程", target: "通识类核心课程" }, // 经济学原理*
  { code: "1000307110070", root: "素质课程", target: "综合素质类" }, // 数据时代的艺术表达
];

function includeOutsideCourses(plan: Program, outside: RawCourse[], terms: Record<string, string>) {
  if (!outside.length) return;
  const planned = new Set<string>();
  const paths: Module[][] = [];
  function index(module: Module, parents: Module[]) {
    const path = [...parents, module];
    paths.push(path);
    for (const course of module.courses) planned.add(course.code);
    for (const child of module.children) index(child, path);
  }
  for (const root of plan.modules) index(root, []);

  for (const { code, root, target } of placements) {
    const raw = outside.find(c => c.code === code);
    if (!raw || planned.has(code)) continue;
    const path = paths.find(p => p[0].name === root && p.at(-1)?.name === target);
    if (!path) continue;
    const course = parseCourse(raw, terms);
    path.at(-1)!.courses.push({ ...course, outsidePlan: true });
    // 教务的学分和审核结论保留原值，工具箱增量沿实际模块层级逐层汇总。
    if (course.state === "PASSED") {
      for (const item of [plan, ...path]) {
        item.outsideEarned = (item.outsideEarned ?? 0) + course.credits;
      }
    }
  }
}

export function parseProgram(html: string): Program {
  const raw = /^\s*var model\s*=\s*(\{.*\});?\s*$/m.exec(html)?.[1];
  if (!raw) throw new CampusError("未找到当前学生的培养方案完成情况。");
  // 只解析数据字面量，不执行教务脚本。返回值中不包含身份、分数或绩点。
  const model = JSON5.parse<Summary & { moduleList: RawModule[]; outerCourseList?: RawCourse[] }>(raw);
  if (!Array.isArray(model.moduleList)) throw new CampusError("未找到培养方案模块。");
  const mapping = /^\s*termMap:\s*(\{[^}]*\})/m.exec(html)?.[1];
  const terms = mapping ? JSON5.parse<Record<string, string>>(mapping) : {};
  const plan: Program = { ...progress(model), modules: model.moduleList.map(item => parseModule(item, terms)) };
  includeOutsideCourses(plan, model.outerCourseList ?? [], terms);
  return plan;
}

const readProgram = cachedRead(5 * 60_000, 1, async (client, path) => {
  const { response } = await client.get(path);
  return parseProgram(await response.text());
});

export function getProgram(client: SchoolConnection, refresh = false) {
  return readProgram(client, "/student/for-std/program-completion-preview", refresh);
}
