"use client";

import { useState } from "react";
import { filters, type CoursePage, type FilterName, type Offering } from "@/lib/campus/types";
import { PageHeading, Pager, updateQuery, useCampusData } from "../shared";

function Search({ result, params }: { result: CoursePage; params: URLSearchParams }) {
  const { options, semester, level } = result;
  const field = (name: FilterName) => (
    <label key={name} className="grid min-w-0 gap-1.5 text-sm text-muted">
      {filters[name]}
      <select className="query-field" name={name}
        defaultValue={name === "semester" ? semester : name === "level" ? level : params.get(name) ?? ""}>
        {name !== "semester" && name !== "level" && <option value="">全部{filters[name]}</option>}
        {options[name].map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
  const input = (name: string, label: string, placeholder: string) => (
    <label className="grid min-w-0 gap-1.5 text-sm text-muted">
      {label}
      <input className="query-field" name={name} type="search" defaultValue={params.get(name) ?? ""} placeholder={placeholder} />
    </label>
  );
  const more: FilterName[] = ["department", "type", "nature", "weekday", "period", "language", "exam", "grade"];
  const [extra, setExtra] = useState(() => [...more, "classCode", "className", "room", "minCredits", "maxCredits"].some(k => params.has(k)));
  return (
    <form className="rounded-2xl border border-[#e2e9f4] bg-[#f7f9fd] p-4 sm:p-6" onSubmit={event => {
      event.preventDefault();
      const query = new URLSearchParams();
      for (const [name, value] of new FormData(event.currentTarget)) {
        const text = String(value).trim();
        if (text) query.set(name, text);
      }
      updateQuery(query);
    }}>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-6 sm:gap-4 lg:grid-cols-[1.55fr_1fr_1fr_1.4fr_1.2fr] sm:[&>label]:col-span-2 lg:[&>label]:col-span-1 sm:max-lg:[&>label:nth-last-child(-n+2)]:col-span-3">
        <div className="col-span-2 min-w-0 lg:col-span-1">{field("semester")}</div>
        {field("level")}{field("campus")}
        {input("name", "课程名称", "输入课程名")}{input("code", "课程代码", "输入课程代码")}
      </div>
      <div className="mt-5 flex flex-wrap items-start justify-between gap-3">
        <button type="button" className="order-1 flex items-center gap-1.5 py-2.5 text-sm font-medium text-brand"
          aria-expanded={extra} aria-controls="extra-fields" onClick={() => setExtra(!extra)}>
          更多筛选
          <svg aria-hidden="true" className={extra ? "size-4 rotate-180" : "size-4"} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
        </button>
          <div id="extra-fields" hidden={!extra} className="order-3 grid w-full grid-cols-2 gap-3 border-t border-line pt-4 sm:grid-cols-3 lg:grid-cols-4">
            {more.map(field)}
            {input("classCode", "教学班代码", "输入班号")}{input("className", "教学班名称", "输入班名")}
            {input("room", "教室", "教室名称")}
            <div className="grid gap-1.5 text-sm text-muted">
              学分范围
              <div className="flex items-center gap-1.5">
                <input className="query-field" aria-label="最低学分" type="number" min="0" step="any" name="minCredits" placeholder="最低" defaultValue={params.get("minCredits") ?? ""} />
                –
                <input className="query-field" aria-label="最高学分" type="number" min="0" step="any" name="maxCredits" placeholder="最高" defaultValue={params.get("maxCredits") ?? ""} />
              </div>
            </div>
          </div>
        <div className="order-2 flex gap-3">
          <button className="secondary" type="button" onClick={event => {
            event.currentTarget.form?.reset();
            setExtra(false);
            updateQuery(new URLSearchParams());
          }}>重置</button>
          <button type="submit" className="button-primary min-w-[94px]">查询</button>
        </div>
      </div>
    </form>
  );
}

function CourseRow({ item }: { item: Offering }) {
  return (
    <article className="grid gap-x-5 gap-y-3 border-b border-line py-5 text-sm leading-6 md:grid-cols-[1.25fr_.95fr_1.6fr] md:px-3">
      <div>
        <h3 className="font-semibold text-ink sm:text-base">{item.courseName}</h3>
        <div className="mt-1 break-all text-xs text-muted">{item.courseCode}</div>
        <p className="mt-2 flex flex-wrap gap-2 text-xs">
          <span className="rounded bg-blue-50 px-2 py-0.5 font-medium text-[#2358b8]">{item.credits} 学分</span>
          {item.nature && <span className="rounded bg-[#e5f7f2] px-2 py-0.5 text-[#057569]">{item.nature}</span>}
          <span className="text-muted">{item.type}</span>
        </p>
        <div className="mt-1 text-xs text-muted">{[item.hours != null && `${item.hours} 学时`, item.language, item.exam].filter(Boolean).join(" · ")}</div>
      </div>
      <div className="min-w-0">
        <div className="break-words font-medium">{item.className || item.classCode}</div>
        {item.classCode !== item.className && <p className="mt-0.5 break-all text-xs text-muted">{item.classCode}</p>}
        <div className="mt-2">{item.teachers.join("、") || "教师未公布"}</div>
        <div className="text-xs text-muted">{item.department}</div>
      </div>
      <div>
        <div className="mb-1 text-xs font-medium text-muted">{item.campus}</div>
        {item.meetings.length ? item.meetings.map((slot, i) => (
          <p key={i} className="mb-1.5 last:mb-0">
            {slot.weekday ? <><span className="font-medium text-[#2455a6]">{slot.weekday} {slot.periods}</span>　{slot.weeks}<br />
              <span className="text-muted">{slot.location}</span></> : slot.text}
          </p>
        )) : <span className="text-muted">暂无排课信息</span>}
      </div>
    </article>
  );
}

export default function CourseSearch() {
  const { data, params, state, updating, refreshButton } = useCampusData<CoursePage>();
  const formKey = new URLSearchParams(params);
  formKey.delete("page");
  return (
    <>
      <PageHeading title="全校开课查询" original="http://jxgl.dlut.edu.cn/student/for-std/lesson-search">
        {refreshButton}
        <a href="http://jxgl.dlut.edu.cn/student/for-std/course-select" target="_blank" rel="noopener noreferrer" className="hover:underline">学生选课 ↗</a>
      </PageHeading>
      {state}
      {data && (
        <div className="campus-results" aria-busy={updating} inert={updating}>
          <Search result={data} params={params} key={formKey.toString()} />
          <div className="my-5 flex items-center justify-between">
            <h2 className="font-semibold">教学班 <span className="ml-1.5 text-brand">{data.total.toLocaleString("zh-CN")}</span></h2>
            {data.pages > 0 && <span className="text-sm text-muted">第 {data.page} / {data.pages} 页</span>}
          </div>
          <div className="hidden grid-cols-[1.25fr_.95fr_1.6fr] gap-5 rounded-lg bg-[#f4f7fb] px-3 py-3 text-sm font-medium text-muted md:grid">
            <span>课程信息</span><span>教学班与教师</span><span>上课时间与地点</span>
          </div>
          {data.offerings.map(item => <CourseRow key={item.id} item={item} />)}
          {!data.offerings.length && <p role="status" className="py-12 text-center text-muted">没有符合条件的教学班</p>}
          <Pager page={data.page} pages={data.pages} />
        </div>
      )}
    </>
  );
}
