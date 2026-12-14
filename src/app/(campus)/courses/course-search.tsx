"use client";

import { useState } from "react";
import { Button, Empty, Input, InputNumber, Select, Tag } from "tdesign-react/lib";
import { ChevronDownIcon, ChevronUpIcon, LocationIcon, SearchIcon, TimeIcon } from "tdesign-icons-react";
import { filters, type CoursePage, type FilterName, type Offering } from "@/lib/campus/types";
import { useCampusUrl } from "@/components/webvpn-link";
import { CampusState, PageHeading, Pager, updateQuery, RefreshButton } from "../shared";
import { useCampusData } from "../use-campus-data";

const textFields = {
  name: "课程名称", code: "课程代码", classCode: "教学班代码", className: "教学班名称", room: "教室",
};
const advanced: FilterName[] = ["department", "type", "nature", "weekday", "period", "language", "exam", "grade"];
const queryKeys = [...Object.keys(filters), ...Object.keys(textFields), "minCredits", "maxCredits"];
const fieldClass = "flex min-w-0 flex-col gap-1.5 text-sm text-ink";

function Search({ result, params }: { result: CoursePage; params: URLSearchParams }) {
  const { options, semester, level } = result;
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...Object.fromEntries(params), semester, level }));
  const [extra, setExtra] = useState(() =>
    [...advanced, "classCode", "className", "room", "minCredits", "maxCredits"].some(key => params.has(key)));
  const invalidRange = !!values.minCredits && !!values.maxCredits && Number(values.minCredits) > Number(values.maxCredits);

  function change(name: string, value: string) {
    setValues(current => ({ ...current, [name]: value }));
  }

  function select(name: FilterName) {
    const required = name === "semester" || name === "level";
    return (
      <label key={name} className={fieldClass} onKeyDown={e => {
        if (e.key === "Enter") e.preventDefault();
      }}>
        {filters[name]}
        <Select
          inputProps={{ name }}
          options={options[name]}
          value={values[name] ?? ""}
          onChange={value => change(name, String(value ?? ""))}
          placeholder={required ? `选择${filters[name]}` : `全部${filters[name]}`}
          clearable={!required}
          filterable={name === "department" || name === "semester" || name === "type"}
        />
      </label>
    );
  }

  const text = (name: keyof typeof textFields) => (
    <label className={fieldClass}>
      {textFields[name]}
      <Input name={name} value={values[name] ?? ""} clearable maxlength={120}
        placeholder={`输入${textFields[name]}`} onChange={value => change(name, String(value))} />
    </label>
  );

  const credits = (name: "minCredits" | "maxCredits", label: string) => (
    <label className="min-w-0 flex-1">
      <span className="sr-only">{label}学分</span>
      <InputNumber theme="normal" min={0} allowInputOverLimit={false} style={{ width: "100%" }}
        placeholder={label} inputProps={{ name }} status={invalidRange ? "error" : "default"}
        value={values[name] ?? ""} onChange={value => change(name, String(value ?? ""))} />
    </label>
  );

  return (
    <form className="surface p-4 sm:p-6" aria-label="筛选教学班" onSubmit={event => {
      event.preventDefault();
      if (invalidRange) return;
      const query = new URLSearchParams();
      for (const name of queryKeys) {
        const value = values[name]?.trim();
        if (value) query.set(name, value);
      }
      updateQuery(query);
    }}>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-6 xl:grid-cols-[1.6fr_1fr_1.1fr_1.35fr_1.2fr] sm:[&>label]:col-span-2 sm:max-xl:[&>label:nth-last-child(-n+2)]:col-span-3 xl:[&>label]:col-span-1">
        <div className="col-span-2 min-w-0 xl:col-span-1">{select("semester")}</div>
        {select("level")}
        {select("campus")}
        {text("name")}
        {text("code")}
      </div>
      <div id="extra-fields" hidden={!extra} className="mt-5 grid grid-cols-2 gap-4 border-t border-line pt-5 sm:grid-cols-3 xl:grid-cols-4 max-sm:[&>label:first-child]:col-span-2">
        {advanced.map(select)}
        {text("classCode")}
        {text("className")}
        {text("room")}
        <div className={`${fieldClass} max-sm:col-span-2`}>
          学分范围
          <div className="flex items-center gap-2">
            {credits("minCredits", "最低")}
            <span className="text-muted" aria-hidden="true">–</span>
            {credits("maxCredits", "最高")}
          </div>
        </div>
      </div>
      {invalidRange && <p role="alert" className="mt-3 text-sm text-danger">最低学分不能高于最高学分</p>}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="text" theme="primary" aria-expanded={extra} aria-controls="extra-fields"
          suffix={extra ? <ChevronUpIcon /> : <ChevronDownIcon />} onClick={() => setExtra(!extra)}>
          更多筛选
        </Button>
        <div className="flex gap-2 sm:gap-3">
          <Button type="button" theme="default" variant="outline" onClick={() => {
            setValues({ semester: options.current, level: options.defaultLevel });
            setExtra(false);
            updateQuery(new URLSearchParams());
          }}>重置</Button>
          <Button type="submit" theme="primary" icon={<SearchIcon />} disabled={invalidRange}>查询</Button>
        </div>
      </div>
    </form>
  );
}

const columns = "grid gap-x-5 gap-y-3 sm:grid-cols-[1.1fr_1fr_1.35fr] xl:grid-cols-[1.1fr_1fr_.8fr_1.4fr]";

function CourseRow({ item }: { item: Offering }) {
  const teachers = item.teachers.join("、") || "教师未公布";
  return (
    <article className={`${columns} border-b border-line px-4 py-5 text-sm leading-6 wrap-anywhere hover:bg-hover sm:px-6`}>
      <div>
        <h3 className="text-[15px] font-semibold text-ink">{item.courseName}</h3>
        <div className="mt-1 text-xs text-muted tabular-nums">{item.courseCode}</div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Tag size="small" variant="light" theme="primary">{item.credits} 学分</Tag>
          {item.nature && <Tag size="small" variant="light" theme="success">{item.nature}</Tag>}
          <span className="text-xs text-muted">{item.type}</span>
        </div>
        <p className="mt-2 text-xs text-muted">
          {[item.hours != null && `${item.hours} 学时`, item.language, item.exam].filter(Boolean).join(" · ")}
        </p>
      </div>
      <div>
        <div className="font-medium">{item.className || item.classCode}</div>
        {item.className && item.classCode !== item.className && <p className="mt-1 text-xs text-muted tabular-nums">{item.classCode}</p>}
        <p className="mt-2 text-xs text-muted">{item.department}</p>
        <p className="mt-1 xl:hidden">{teachers}</p>
      </div>
      <div className="hidden xl:block">{teachers}</div>
      <div className="space-y-2">
        {item.meetings.length ? item.meetings.map((slot, i) => (
          <div key={i}>
            <div className="flex items-start gap-1.5">
              <TimeIcon aria-hidden="true" className="mt-1 shrink-0 text-muted" size={15} />
              {slot.weekday ? <span>{slot.weekday} {slot.periods}　{slot.weeks}</span> : slot.text}
            </div>
            {(slot.location || item.campus) && (
              <div className="flex items-start gap-1.5 text-[13px] text-muted">
                <LocationIcon aria-hidden="true" className="mt-1 shrink-0" size={15} />
                {[!slot.location?.includes(item.campus) && item.campus, slot.location].filter(Boolean).join(" · ")}
              </div>
            )}
          </div>
        )) : <div className="text-muted">{[item.campus, "暂无排课信息"].filter(Boolean).join(" · ")}</div>}
      </div>
    </article>
  );
}

export default function CourseSearch() {
  const campusUrl = useCampusUrl();
  const { data, params, state, updating, refresh } = useCampusData<CoursePage>();
  const formKey = new URLSearchParams(params);
  formKey.delete("page");
  return (
    <>
      <PageHeading title="全校开课查询">
        {data && <RefreshButton updating={updating} onClick={refresh} />}
        <a href={campusUrl("http://jxgl.dlut.edu.cn/student/for-std/course-select")} target="_blank" rel="noopener noreferrer" className="hover:underline">学生选课 ↗</a>
      </PageHeading>
      <CampusState state={state} />
      {data && (
        <div className="campus-results space-y-5" aria-busy={updating} inert={updating}>
          <Search result={data} params={params} key={formKey.toString()} />
          <section className="surface" aria-labelledby="lessons">
            <div className="flex items-center justify-between px-4 py-5 sm:px-6">
              <h2 className="text-base font-semibold" id="lessons">教学班 <span className="ml-1.5 text-sm text-muted tabular-nums">{data.total.toLocaleString("zh-CN")}</span></h2>
              {data.pages > 0 && <span className="text-sm text-muted">第 {data.page} / {data.pages} 页</span>}
            </div>
            {data.offerings.length > 0 ? (
              <>
                <div className={`${columns} bg-subtle px-6 py-3 text-sm font-medium text-muted max-sm:hidden`}>
                  <span>课程信息</span>
                  <span>教学班<span className="xl:hidden">与教师</span></span>
                  <span className="hidden xl:block">授课教师</span>
                  <span>上课时间与地点</span>
                </div>
                {data.offerings.map(item => <CourseRow key={item.id} item={item} />)}
                {data.pages > 1 && <div className="px-4 pb-5"><Pager page={data.page} pages={data.pages} /></div>}
              </>
            ) : (
              <div role="status" className="pb-10"><Empty description="没有符合条件的教学班" /></div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
