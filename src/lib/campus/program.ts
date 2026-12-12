import JSON5 from "json5";
import { CampusError, type SchoolConnection } from "./connection.ts";
import { statusLabels, type CourseState, type Module, type Program } from "./types.ts";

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

function parseModule(item: RawModule, terms: Record<string, string>): Module {
  return {
    name: item.nameZh, ...progress(item), passed: item.finalResultType.$name === "PASSED",
    courses: item.courseList.map(c => {
      const state = c.finalResultType?.$name;
      if (!Object.hasOwn(statusLabels, state)) throw new CampusError("未识别教务课程的最终检查状态。");
      return {
        code: c.code, name: c.nameZh, credits: c.credits, required: c.compulsory,
        terms: c.terms.map(t => terms[t.$name] || t.$name), state,
      };
    }),
    children: item.children.map(child => parseModule(child, terms)),
  };
}

export function parseProgram(html: string): Program {
  const raw = /^\s*var model\s*=\s*(\{.*\});?\s*$/m.exec(html)?.[1];
  if (!raw) throw new CampusError("未找到当前学生的培养方案完成情况。");
  // 只解析数据字面量，不执行教务脚本。返回值中不包含身份、分数或绩点。
  const model = JSON5.parse<Summary & { moduleList: RawModule[] }>(raw);
  if (!Array.isArray(model.moduleList)) throw new CampusError("未找到培养方案模块。");
  const mapping = /^\s*termMap:\s*(\{[^}]*\})/m.exec(html)?.[1];
  const terms = mapping ? JSON5.parse<Record<string, string>>(mapping) : {};
  return { ...progress(model), modules: model.moduleList.map(item => parseModule(item, terms)) };
}

export async function getProgram(client: SchoolConnection) {
  const { response } = await client.get("/student/for-std/program-completion-preview");
  return parseProgram(await response.text());
}
