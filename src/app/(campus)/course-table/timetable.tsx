"use client";

import { useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { Button, Dialog, Empty, Select, Tag } from "tdesign-react/lib";
import { ArrowRightIcon, ChevronLeftIcon, ChevronRightIcon, ChevronDownIcon, LocationIcon, UserIcon } from "tdesign-icons-react";
import type { Timetable, TimetableCourse } from "@/lib/campus/types";
import { groupOverlaps, slotsFor, weekDates, weekLabel, weekdays, type Slot } from "@/lib/campus/week";
import { CampusState, PageHeading, updateQuery, RefreshButton } from "../shared";
import { useCampusData } from "../use-campus-data";
import styles from "./timetable.module.css";

const palette = [
  ["#215dc8", "#ebf3ff"], ["#077361", "#e4f7f1"], ["#7153ba", "#f1edff"],
  ["#965114", "#fff3df"], ["#a83563", "#fcecf4"], ["#06738d", "#e4f6fc"],
];

function timeLabel(data: Timetable, slot: Slot) {
  if (slot.from < 0 || slot.to < 0) return `${slot.start}–${slot.end}`;
  const start = data.periods[slot.from].index;
  const end = data.periods[slot.to].index;
  return `第 ${start === end ? start : start + "–" + end} 节 · ${slot.start}–${slot.end}`;
}

function courseStatus(course: TimetableCourse) {
  if (!course.needsSchedule) return "无需排课";
  if (!course.published) return "排课未发布";
  if (course.exempt) return "免听";
}

function CourseDetail({ data, index, slots, close }: {
  data: Timetable; index: number; slots: Slot[]; close: () => void;
}) {
  const course = data.courses[index];
  const meetings = slots.filter(s => s.courseIndex === index);
  return (
    <Dialog visible header={course.name} footer={false} placement="center" width="min(510px, calc(100vw - 32px))"
      onClose={close} closeOnEscKeydown>
      <div className="max-h-[65dvh] overflow-auto text-sm leading-6 text-ink">
        <div className="flex flex-wrap items-center gap-2">
          <Tag theme="primary" variant="light">{course.credits} 学分</Tag>
          {courseStatus(course) && <Tag variant="light">{courseStatus(course)}</Tag>}
          <span className="text-muted">教学班 {course.classCode}</span>
        </div>
        {!!course.teachers.length && <p className="mt-3">授课教师　{course.teachers.join("、")}</p>}
        <div className="mt-4 divide-y divide-line border-y border-line">
          {meetings.length ? meetings.map((slot, i) => (
            <div key={i} className="py-3">
              <p className="font-semibold">{weekdays[slot.day]}　{timeLabel(data, slot)}</p>
              <p className="text-brand">{weekLabel(slot.weeks)}</p>
              <p>{slot.location || "地点待定"}</p>
              {!!slot.teachers.length && <p className="text-muted">{slot.teachers.join("、")}</p>}
            </div>
          )) : <p className="py-4 text-muted">{courseStatus(course) || "暂无排课信息"}</p>}
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <span className="text-muted">课程代码 {course.code}</span>
          <Link className="inline-flex items-center gap-1 text-brand hover:underline"
            href={`/courses?${new URLSearchParams({ semester: data.semester, code: course.code })}`}>
            查开课 <ArrowRightIcon size={16} />
          </Link>
        </div>
      </div>
    </Dialog>
  );
}

function Schedule({ data }: { data: Timetable }) {
  const [week, setWeek] = useState<number | null>(data.currentWeek);
  const [selected, setSelected] = useState<number | null>(null);
  const dates = week === null ? [] : weekDates(data, week);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  const index = week === null ? -1 : data.weeks.indexOf(week);
  const all = useMemo(() => slotsFor(data, null), [data]);
  const slots = useMemo(() => week === null ? all : slotsFor(data, week), [data, week, all]);
  const listOnly = slots.some(s => s.from < 0 || s.to < 0);
  const dayRange = week === null ? [data.startDate, data.endDate] : [dates[0], dates[6]];

  function chooseSemester(value: string) {
    updateQuery(new URLSearchParams(value === data.currentSemester ? {} : { semester: value }));
  }

  function card(slot: Slot, stacked: boolean, key: number) {
    const course = data.courses[slot.courseIndex];
    const [accent, tint] = palette[slot.courseIndex % palette.length];
    const teachers = slot.teachers.length ? slot.teachers : course.teachers;
    return (
      <button type="button" key={key} className={styles.session} onClick={() => setSelected(slot.courseIndex)}
        style={{ "--accent": accent, "--tint": tint } as CSSProperties}>
        <span className={stacked ? styles.alwaysTime : styles.time}>{timeLabel(data, slot)}</span>
        <strong>{course.name}</strong>
        {course.exempt && <span>免听</span>}
        {week === null && <span className={styles.weeks}>{weekLabel(slot.weeks)}</span>}
        <span className={styles.detail}><LocationIcon size={14} />{slot.location || "地点待定"}</span>
        {!!teachers.length && <span className={styles.detail}><UserIcon size={14} />{teachers.join("、")}</span>}
      </button>
    );
  }

  return (
    <>
      <section className={`surface ${styles.panel}`} aria-label="学期课表">
        <div className={styles.toolbar}>
          <label className={styles.semester}>
            <span className="sr-only">学期</span>
            <Select value={data.semester} options={data.semesters} inputProps={{ name: "semester" }}
              filterable onChange={value => chooseSemester(String(value))} />
          </label>
          <div className={styles.weekControl}>
            <Button tag="button" theme="default" variant="outline" shape="square" aria-label="上一周"
              icon={<ChevronLeftIcon />} disabled={index <= 0} onClick={() => setWeek(data.weeks[index - 1])} />
            <label className={styles.weekSelect}>
              <span className="sr-only">教学周</span>
              <Select value={week ?? 0} inputProps={{ name: "week" }}
                options={[{ value: 0, label: "全部周次" }, ...data.weeks.map(n => ({ value: n, label: `第 ${n} 周` }))]}
                onChange={value => setWeek(Number(value) || null)} />
            </label>
            <Button tag="button" theme="default" variant="outline" shape="square" aria-label="下一周"
              icon={<ChevronRightIcon />} disabled={index < 0 || index >= data.weeks.length - 1}
              onClick={() => setWeek(data.weeks[index + 1])} />
            <Button tag="button" variant="outline" theme="primary" disabled={data.semester === data.currentSemester && week === data.currentWeek}
              onClick={() => data.semester !== data.currentSemester ? chooseSemester(data.currentSemester) : setWeek(data.currentWeek)}>本周</Button>
          </div>
          <p className="text-sm text-muted tabular-nums" aria-live="polite">
            {dayRange.map(date => date.slice(5).replace("-", "/")).join(" – ")}
            <span className="mx-2">·</span>{week === null ? data.sessions.length : slots.length} 次课
          </p>
        </div>
        {!slots.length ? (
          <div className="border-t border-line py-12">
            <Empty description={!data.courses.length ? "本学期暂无课程" : week === null ? "本学期暂无已发布的排课" : "本周没有排课"}
              action={all.length > 0 ? <Button theme="primary" variant="text" onClick={() => setWeek(null)}>查看全部周次</Button> : undefined} />
          </div>
        ) : (
          <div className={`${styles.grid} ${listOnly ? styles.list : ""}`}>
            <div className={styles.axis}>
              <div className={styles.corner}>节次</div>
              {data.periods.map((p, i) => (
                <div key={p.index} className={styles.period} style={{ gridRow: i + 2 }}>
                  <strong>{p.index}</strong><span>{p.start}</span><span>{p.end}</span>
                </div>
              ))}
            </div>
            {weekdays.map((name, day) => {
              const entries = slots.filter(s => s.day === day);
              const date = dates[day];
              const current = today === date;
              return (
                <section key={name} className={styles.day} aria-label={name} data-empty={!entries.length}
                  data-today={current} style={{ "--col": day + 2 } as CSSProperties}>
                  <h3 className={styles.dayTitle}>
                    {name} {date && <time dateTime={date}>{date.slice(5).replace("-", "/")}</time>}
                    {current && <span>今天</span>}
                  </h3>
                  {data.periods.map((p, i) => <div key={p.index} className={styles.cell} aria-hidden style={{ gridRow: i + 2 }} />)}
                  {groupOverlaps(entries).map((group, i) => (
                    <div key={i} className={styles.cluster}
                      style={{ gridRow: `${group.from + 2} / ${group.to + 3}` }}>
                      {group.slots.map((slot, j) => card(slot, group.slots.length > 1, j))}
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
        )}
      </section>

      {data.courses.length > 0 && (
        <details className="surface group mt-5 px-4 sm:px-6">
          <summary className="flex cursor-pointer list-none items-center gap-3 py-5 [&::-webkit-details-marker]:hidden">
            <h2 className="text-base font-semibold">学期课程</h2>
            <span className="text-sm text-muted">{data.courses.length} 个教学班</span>
            <ChevronDownIcon className="ml-auto text-muted group-open:rotate-180" />
          </summary>
          {data.courses.map((course, i) => (
            <button key={course.classCode} className="flex w-full flex-wrap items-center gap-2 border-t border-line py-4 text-left text-sm hover:text-brand"
              type="button" onClick={() => setSelected(i)}>
              <span className="font-medium">{course.name}</span>
              {courseStatus(course) && <Tag size="small" variant="light">{courseStatus(course)}</Tag>}
              <span className="ml-auto text-muted">{course.credits} 学分</span><ChevronRightIcon />
            </button>
          ))}
        </details>
      )}
      {selected !== null && <CourseDetail data={data} index={selected} slots={all} close={() => setSelected(null)} />}
    </>
  );
}

export default function CourseTable() {
  const { data, state, updating, refresh } = useCampusData<Timetable>();
  return (
    <>
      <PageHeading title="我的课表">
        {data && <RefreshButton updating={updating} onClick={refresh} />}
      </PageHeading>
      <CampusState state={state} />
      {data && (
        <div className="campus-results" aria-busy={updating} inert={updating}>
          <Schedule data={data} key={data.semester} />
        </div>
      )}
    </>
  );
}
