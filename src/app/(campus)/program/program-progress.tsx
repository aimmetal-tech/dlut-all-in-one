"use client";

import Link from "next/link";
import { useState } from "react";
import { statusLabels, type Module, type PlanCourse, type Program } from "@/lib/campus/types";
import { PageHeading, useCampusData } from "../shared";

const modes = ["全部", "未修必修课", "在读", "不通过", "计划外归入"] as const;
type Mode = typeof modes[number];
const colors = {
  PASSED: "text-teal-800 bg-teal-50",
  UNREPAIRED: "text-slate-600 bg-slate-100",
  TAKING: "text-blue-700 bg-blue-50",
  FAILED: "text-red-700 bg-red-50",
};

function matches(course: PlanCourse, mode: Mode) {
  if (mode === "计划外归入") return course.outsidePlan === true;
  if (mode === "未修必修课") return course.required && course.state === "UNREPAIRED";
  return mode === "全部" || statusLabels[course.state] === mode;
}

function selectModules(modules: Module[], mode: Mode, query: string): Module[] {
  return modules.flatMap(module => {
    const text = module.name.toLowerCase().includes(query) ? "" : query;
    const courses = module.courses.filter(c => matches(c, mode) && (c.code + c.name).toLowerCase().includes(text));
    const children = selectModules(module.children, mode, text);
    return courses.length || children.length || (mode === "全部" && !text) ? [{ ...module, courses, children }] : [];
  });
}

function Course({ course }: { course: PlanCourse }) {
  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-2 border-t border-line py-3 text-sm sm:grid-cols-[minmax(0,1fr)_64px_76px_86px_72px]">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          {course.name}
          {course.outsidePlan && (
            <span className="rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900">教务原列于「计划外完成情况」</span>
          )}
        </p>
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted">
          <span>{course.code}</span>
          {course.terms.length > 0 && <span>学期 {course.terms.map(term => term.replace(/^TERM_/, "")).join("、")}</span>}
        </p>
      </div>
      <span className="text-muted">{course.required ? "必修" : "选修"}</span>
      <span>{course.credits} 学分</span>
      <span className={`w-fit rounded-md px-2 py-1 text-xs ${colors[course.state]}`}>{statusLabels[course.state]}</span>
      <Link className="text-sm font-medium text-brand hover:underline max-sm:col-span-2 sm:text-right"
        aria-label={`查询${course.name}开课情况`} href={`/courses?code=${encodeURIComponent(course.code)}`}>查开课 →</Link>
    </div>
  );
}

function ModuleList({ modules, open, root = false }: { modules: Module[]; open: boolean; root?: boolean }) {
  return modules.map((item, index) => (
    <details key={index} open={open} className={root ? "mb-3 rounded-xl border border-line bg-white px-4 sm:px-5" : "border-t border-line"}>
      <summary className="cursor-pointer py-4 marker:text-muted">
        <span className={root ? "font-bold" : "text-sm font-semibold"}>{item.name}</span>
        <span className={`ml-2 rounded-md px-2 py-1 text-xs ${item.passed ? "bg-teal-50 text-teal-800" : "bg-orange-50 text-amber-800"}`}>
          {item.outsideEarned ? "教务" : ""}{item.passed ? "已通过" : "未通过"}
        </span>
        <span className="ml-3 text-sm text-muted max-sm:mt-1.5 max-sm:ml-5 max-sm:block sm:float-right">
          {item.earned + (item.outsideEarned ?? 0)}{(!item.outsideEarned || item.required > 0) && ` / ${item.required}`} 学分
          {item.outsideEarned != null && <span className="text-amber-800"> · 含计划外 {item.outsideEarned}</span>}
          {item.taking > 0 && ` · 在读 ${item.taking}`}
        </span>
      </summary>
      <div className="sm:ml-5">
        {item.courses.map((course, i) => <Course key={i} course={course} />)}
        <ModuleList modules={item.children} open={open} />
      </div>
    </details>
  ));
}

export default function ProgramProgress() {
  const { data, state, updating, refreshButton } = useCampusData<Program>();
  const [mode, setMode] = useState<Mode>("全部");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const modules = data && selectModules(data.modules, mode, query.trim().toLowerCase());
  const hasOutside = data && selectModules(data.modules, "计划外归入", "").length > 0;
  const earned = data && data.earned + (data.outsideEarned ?? 0);
  const filtered = mode !== "全部" || !!query.trim();
  return (
    <>
      <PageHeading title="培养方案完成情况" original="http://jxgl.dlut.edu.cn/student/for-std/program-completion-preview">
        {refreshButton}
      </PageHeading>
      {state}
      {data && modules && (
        <div className="campus-results" aria-busy={updating} inert={updating}>
          <section className="rounded-2xl bg-[#edf4ff] p-5 sm:p-7">
            <div className="flex flex-wrap items-end gap-4">
              <div className="mr-auto">
                <h2 className="mb-1 text-sm text-[#425a84]">{data.outsideEarned ? "工具箱已完成" : "已完成"} / 要求学分</h2>
                <p className="font-semibold tabular-nums"><span className="text-[32px] font-bold text-brand">{earned}</span> / {data.required}</p>
                {data.outsideEarned != null && (
                  <p className="mt-1 text-sm text-[#425a84]">教务已完成 {data.earned} 学分 + 计划外归入 {data.outsideEarned} 学分</p>
                )}
              </div>
              <span className="text-sm">在读 <strong className="text-lg">{data.taking}</strong> 学分</span>
            </div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-[#d7e4fa]">
              <div className="h-full rounded-full bg-brand" style={{ width: data.required && earned ? Math.min(100, earned / data.required * 100) + "%" : "0" }} />
            </div>
          </section>
          <div className="mt-7 mb-4 flex flex-wrap items-center justify-between gap-3">
            <div role="group" aria-label="课程完成情况" className="flex flex-wrap gap-1 text-sm text-muted">
              {modes.filter(m => m !== "计划外归入" || hasOutside).map(m => <button key={m} aria-pressed={m === mode} onClick={() => setMode(m)}
                className="rounded-lg px-2 py-2 aria-pressed:bg-blue-50 aria-pressed:font-semibold aria-pressed:text-brand sm:px-3">{m}</button>)}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="field h-10 w-48 text-sm"><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索课程或模块" aria-label="搜索课程或模块" /></label>
              {!filtered && <button className="text-sm text-brand" onClick={() => setExpanded(!expanded)}>{expanded ? "全部收起" : "全部展开"}</button>}
            </div>
          </div>
          <ModuleList key={`${mode}${query}${expanded}`} modules={modules} open={filtered || expanded} root />
          {!modules.length && <p role="status" className="py-10 text-center text-muted">没有匹配的课程</p>}
        </div>
      )}
    </>
  );
}
