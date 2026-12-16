import type { ClassSession, Timetable, TimetableCourse } from "./types.ts";

export const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const dayMs = 86_400_000;

export function courseStatus(course: TimetableCourse) {
  if (course.status) return course.status;
  if (!course.needsSchedule) return "无需排课";
  if (!course.published) return "排课未发布";
  if (course.exempt) return "免听";
}

function weekday(date: string) {
  return (new Date(date).getUTCDay() + 6) % 7;
}

export function weekDates(table: Timetable, week: number) {
  // 用实际排课日期校准第一周的周一，避免学期从周中开始时错位。
  const first = table.sessions[0];
  const date = first?.date ?? table.startDate;
  const start = Date.parse(date) + ((week - (first?.week ?? 1)) * 7 - weekday(date)) * dayMs;
  return weekdays.map((_, i) => new Date(start + i * dayMs).toISOString().slice(0, 10));
}

export function weekLabel(weeks: number[]) {
  const ranges: string[] = [];
  for (let i = 0; i < weeks.length; i++) {
    const start = weeks[i];
    while (weeks[i + 1] === weeks[i] + 1) i++;
    ranges.push(weeks[i] === start ? String(start) : `${start}–${weeks[i]}`);
  }
  return ranges.join("、") + " 周";
}

export type Slot = Pick<ClassSession, "courseIndex" | "location" | "teachers" | "start" | "end"> & {
  day: number;
  weeks: number[];
  from: number;
  to: number;
};

export function slotsFor(table: Timetable, week: number | null) {
  const slots = new Map<string, Slot>();
  for (const session of table.sessions) {
    if (week !== null && session.week !== week) continue;
    const { courseIndex, start, end, location } = session;
    const day = weekday(session.date);
    const key = JSON.stringify([courseIndex, day, start, end, location, session.teachers.toSorted()]);
    let slot = slots.get(key);
    if (!slot) {
      slot = {
        day, courseIndex, start, end, location, weeks: [], teachers: session.teachers,
        from: table.periods.findIndex(p => p.start === start),
        to: table.periods.findIndex(p => p.end === end),
      };
      slots.set(key, slot);
    }
    if (!slot.weeks.includes(session.week)) slot.weeks.push(session.week);
  }
  return [...slots.values()].sort((a, b) => a.day - b.day || a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}

export function groupOverlaps(slots: Slot[]) {
  // 同一天内时间重叠的课共用一个网格，保留各自的节次和周次。
  const groups: { from: number; to: number; slots: Slot[] }[] = [];
  for (const slot of slots) {
    const last = groups.at(-1);
    if (!last || slot.from > last.to) {
      groups.push({ from: slot.from, to: slot.to, slots: [slot] });
    } else {
      last.to = Math.max(last.to, slot.to);
      last.slots.push(slot);
    }
  }
  return groups;
}
