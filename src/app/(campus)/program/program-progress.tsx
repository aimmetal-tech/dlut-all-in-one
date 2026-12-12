"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, Input, Progress, Radio, Tag } from "tdesign-react/lib";
import {
  ArrowRightIcon, ChevronRightIcon, SearchIcon, UnfoldLessIcon, UnfoldMoreIcon,
} from "tdesign-icons-react";
import { statusLabels, type Module, type PlanCourse, type Program } from "@/lib/campus/types";
import { PageHeading, useCampusData } from "../shared";

const modes = ["全部", "未修必修课", "在读", "不通过", "计划外归入"] as const;
type Mode = typeof modes[number];
const statusThemes = {
  PASSED: "success",
  UNREPAIRED: "default",
  TAKING: "primary",
  FAILED: "danger",
} as const;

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
    <div className="grid grid-cols-[auto_auto_1fr_auto] items-center gap-x-3 gap-y-2 border-t border-line py-3.5 text-sm sm:grid-cols-[minmax(0,1fr)_50px_72px_80px_auto]">
      <div className="col-span-full min-w-0 sm:col-span-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{course.name}</span>
          {course.outsidePlan && (
            <Tag size="small" theme="warning" variant="light">教务原列于「计划外完成情况」</Tag>
          )}
        </div>
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted">
          <span>{course.code}</span>
          {course.terms.length > 0 && <span>学期 {course.terms.map(term => term.replace(/^TERM_/, "")).join("、")}</span>}
        </p>
      </div>
      <span className="text-muted">{course.required ? "必修" : "选修"}</span>
      <span className="tabular-nums">{course.credits} 学分</span>
      <div><Tag size="small" theme={statusThemes[course.state]} variant="light">{statusLabels[course.state]}</Tag></div>
      <Link className="inline-flex items-center gap-1 text-brand hover:underline"
        aria-label={`查询${course.name}开课情况`} href={`/courses?code=${encodeURIComponent(course.code)}`}>
        查开课 <ArrowRightIcon aria-hidden="true" size={15} />
      </Link>
    </div>
  );
}

function ModuleList({ modules, open, root = false }: { modules: Module[]; open: boolean; root?: boolean }) {
  return modules.map((item, index) => {
    const earned = item.earned + (item.outsideEarned ?? 0);
    return (
      <details key={index} open={open} className="border-t border-line open:[&>summary>svg]:rotate-90">
        <summary className="flex cursor-pointer list-none items-center gap-2 py-4 hover:text-brand [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon aria-hidden="true" size={17} className="shrink-0 text-muted transition-transform" />
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
            <span className={root ? "text-[15px] font-semibold" : "text-sm font-medium"}>{item.name}</span>
            <Tag size="small" theme={item.passed ? "success" : "warning"} variant="light">
              {item.outsideEarned ? "教务" : ""}{item.passed ? "已通过" : "未通过"}
            </Tag>
            <span className="w-full text-sm text-muted tabular-nums sm:ml-auto sm:w-auto">
              <strong className="font-medium text-ink">{earned}</strong>
              {(!item.outsideEarned || item.required > 0) && ` / ${item.required}`} 学分
              {item.outsideEarned != null && <span className="text-amber-800"> · 含计划外 {item.outsideEarned}</span>}
              {item.taking > 0 && ` · 在读 ${item.taking}`}
            </span>
          </span>
        </summary>
        <div className="sm:ml-2 sm:border-l sm:border-line sm:pl-4">
          {item.courses.map((course, i) => <Course key={i} course={course} />)}
          <ModuleList modules={item.children} open={open} />
        </div>
      </details>
    );
  });
}

function CreditProgress({ data }: { data: Program }) {
  const earned = data.earned + (data.outsideEarned ?? 0);
  const percent = data.required ? Math.min(100, earned / data.required * 100) : 0;
  return (
    <section className="surface flex flex-wrap items-center justify-between gap-5 p-5 sm:px-7 sm:py-6">
      <div className="flex items-center gap-4 sm:gap-6">
        <Progress theme="circle" percentage={percent} size={82} strokeWidth={7} trackColor="#e9f1ff"
          label={<span className="text-base font-semibold text-brand">{Number(percent.toFixed(1))}%</span>} />
        <div>
          <h2 className="text-sm text-muted">{data.outsideEarned ? "工具箱已完成" : "已完成"} / 要求学分</h2>
          <p className="mt-1 flex items-baseline gap-2 text-lg text-muted tabular-nums">
            <strong className="text-3xl font-semibold text-ink">{earned}</strong> / {data.required}
          </p>
        </div>
      </div>
      <dl className="flex gap-4 text-center tabular-nums max-sm:w-full max-sm:justify-between max-sm:border-t max-sm:border-line max-sm:pt-4 sm:gap-8 sm:border-l sm:border-line sm:pl-8 xl:gap-14 xl:px-14">
        {data.outsideEarned != null && (
          <>
            <div><dt className="text-xs text-muted sm:text-sm">教务已完成</dt><dd className="mt-1 text-xl font-semibold">{data.earned}</dd></div>
            <div><dt className="text-xs text-muted sm:text-sm">计划外归入</dt><dd className="mt-1 text-xl font-semibold text-brand">+{data.outsideEarned}</dd></div>
          </>
        )}
        <div><dt className="text-xs text-muted sm:text-sm">在读学分</dt><dd className="mt-1 text-xl font-semibold">{data.taking}</dd></div>
      </dl>
    </section>
  );
}

export default function ProgramProgress() {
  const { data, state, updating, refreshButton } = useCampusData<Program>();
  const [mode, setMode] = useState<Mode>("全部");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const modules = data && selectModules(data.modules, mode, query.trim().toLowerCase());
  const hasOutside = data && selectModules(data.modules, "计划外归入", "").length > 0;
  const filtered = mode !== "全部" || !!query.trim();
  return (
    <>
      <PageHeading title="培养方案完成情况" original="http://jxgl.dlut.edu.cn/student/for-std/program-completion-preview">
        {refreshButton}
      </PageHeading>
      {state}
      {data && modules && (
        <div className="campus-results space-y-4 sm:space-y-5" aria-busy={updating} inert={updating}>
          <CreditProgress data={data} />
          <section aria-label="课程模块" className="surface px-4 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-3 py-5">
              <div role="group" aria-label="课程完成情况" className="max-w-full overflow-x-auto max-[480px]:[&_.t-radio-button]:px-1! max-[480px]:[&_.t-radio-button]:text-xs!">
                <Radio.Group<Mode> theme="button" variant="default-filled" value={mode} onChange={setMode}
                  options={modes.filter(m => m !== "计划外归入" || hasOutside)} />
              </div>
              <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
                <label className="min-w-0 flex-1 sm:w-56">
                  <span className="sr-only">搜索课程或模块</span>
                  <Input type="search" clearable prefixIcon={<SearchIcon aria-hidden="true" />}
                    placeholder="搜索课程或模块" value={query} onChange={setQuery} />
                </label>
                {!filtered && (
                  <Button theme="default" variant="text" onClick={() => setExpanded(!expanded)}
                    icon={expanded ? <UnfoldLessIcon /> : <UnfoldMoreIcon />}>
                    {expanded ? "全部收起" : "全部展开"}
                  </Button>
                )}
              </div>
            </div>
            <ModuleList key={`${mode}${query}${expanded}`} modules={modules} open={filtered || expanded} root />
            {!modules.length && <p role="status" className="border-t border-line py-12 text-center text-sm text-muted">没有匹配的课程</p>}
          </section>
        </div>
      )}
    </>
  );
}
