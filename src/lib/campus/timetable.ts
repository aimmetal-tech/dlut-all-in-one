import { load } from "cheerio";
import JSON5 from "json5";
import { cachedRead } from "./cache.ts";
import { CampusError, type SchoolConnection } from "./connection.ts";
import type { ClassSession, Timetable, TimetableCourse } from "./types.ts";

const entry = "/student/for-std/course-table";

type Term = { id: number; startDate: string; endDate: string };
type Unit = { indexNo: number; startTime: number; endTime: number };
type Lesson = { id: number; code: string; course: { code: string; nameZh: string; credits: number } };
type Registration = {
  lessonIds: number[];
  lessons: Lesson[];
  lessonId2Flag: Record<number, string>;
  notAttendLessonIds: number[];
  currentWeek: number;
  weekIndices: number[];
  timeTableLayoutId: number;
};
type Schedule = {
  lessonId: number; date: string; weekIndex: number; startTime: number; endTime: number;
  personName?: string; customPlace?: string;
  room?: { nameZh: string; building?: { nameZh: string; campus?: { nameZh: string } } };
};
type Datum = {
  lessonList: { id: number; teacherAssignmentList: { name: string }[] }[];
  scheduleList: Schedule[];
};

const readEntry = cachedRead(10 * 60_000, 1, async (client, path) => {
  const { response } = await client.get(path);
  const html = await response.text();
  const $ = load(html);
  const select = $('select[name="allSemesters"]');
  const currentSemester = String(select.val() ?? "");
  const semesters = select.find("option[value]").toArray().map(el => ({
    value: $(el).attr("value")!, label: $(el).text().trim(),
  })).filter(o => /^\d+$/.test(o.value));
  const bizTypeId = html.match(/\bvar\s+bizTypeId\s*=\s*(\d+)\s*;/)?.[1];
  const people = new Set([...html.matchAll(/\bdata\[['"]stdPersonId['"]\]\s*=\s*(\d+)\s*;/g)].map(m => m[1]));
  const calendar = html.match(/\bvar\s+semesters\s*=\s*JSON\.parse\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s*\)/)?.[1];
  if (!bizTypeId || !calendar || people.size !== 1 || !semesters.some(s => s.value === currentSemester)) {
    throw new CampusError("未能识别当前学生的课表入口。");
  }
  // 仅读取教务页内嵌的数据字面量。身份参数只在服务端使用。
  const terms: Term[] = JSON.parse(JSON5.parse<string>(calendar));
  const person = Number([...people][0]);
  if (!Number.isSafeInteger(person) || !Array.isArray(terms)) throw new CampusError("教务返回的课表参数异常。");
  return { person, bizTypeId, terms, semesters, currentSemester };
});

function clock(value: number) {
  if (!Number.isInteger(value) || value < 0 || value >= 2400 || value % 100 >= 60) {
    throw new CampusError("教务返回了无效的上课时间。");
  }
  return String(Math.floor(value / 100)).padStart(2, "0") + ":" + String(value % 100).padStart(2, "0");
}

function periods(units: Unit[]) {
  if (!Array.isArray(units) || !units.length) throw new CampusError("未获取到教务作息表。");
  return units.map(u => ({ index: u.indexNo, start: clock(u.startTime), end: clock(u.endTime) }))
    .sort((a, b) => a.index - b.index);
}

function timetableData(data: Registration, detail: Datum) {
  if (!Array.isArray(detail?.lessonList) || !Array.isArray(detail.scheduleList)) {
    throw new CampusError("未获取到完整的排课信息。");
  }
  const teachers = new Map(detail.lessonList.map(l => [l.id, l.teacherAssignmentList.map(t => t.name).filter(Boolean)]));
  const courses: TimetableCourse[] = data.lessons.map(l => {
    const flag = data.lessonId2Flag[l.id];
    if (!l.course?.nameZh || !l.code || !flag) throw new CampusError("教务返回的教学班信息不完整。");
    return {
      name: l.course.nameZh, code: l.course.code, classCode: l.code, credits: l.course.credits,
      teachers: teachers.get(l.id) ?? [], published: flag === "publish",
      exempt: data.notAttendLessonIds.includes(l.id), needsSchedule: flag !== "dontNeedSchedule",
    };
  });
  const indices = new Map(data.lessons.map((l, i) => [l.id, i]));
  const unique = new Map<string, ClassSession>();
  for (const s of detail.scheduleList) {
    const courseIndex = indices.get(s.lessonId);
    if (courseIndex === undefined || !courses[courseIndex].published) continue;
    if (!data.weekIndices.includes(s.weekIndex) || !/^\d{4}-\d{2}-\d{2}$/.test(s.date) ||
        !Number.isFinite(Date.parse(s.date)) || s.startTime >= s.endTime) {
      throw new CampusError("教务返回的排课日期或时间异常。");
    }
    const building = s.room?.building;
    const location = s.customPlace?.trim() ||
      [building?.campus?.nameZh, building?.nameZh, s.room?.nameZh].filter(Boolean).join(" ");
    // 同一堂课按教师拆行；不同教室、不同教学班即便时间重叠也保留。
    const key = JSON.stringify([courseIndex, s.date, s.startTime, s.endTime, location]);
    let item = unique.get(key);
    if (!item) {
      item = {
        courseIndex, date: s.date, week: s.weekIndex, start: clock(s.startTime), end: clock(s.endTime),
        location, teachers: [],
      };
      unique.set(key, item);
    }
    const teacher = s.personName?.trim();
    if (teacher && !item.teachers.includes(teacher)) item.teachers.push(teacher);
  }
  const sessions = [...unique.values()].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  return { courses, sessions };
}

const readSemester = cachedRead(5 * 60_000, 4, async (client, semester) => {
  const { bizTypeId, person } = await readEntry(client, entry);
  const query = new URLSearchParams({ bizTypeId, semesterId: semester });
  const { response } = await client.get(`${entry}/get-data?${query}`, true);
  const data: Registration = await response.json();
  if (!Array.isArray(data?.lessons) || !Array.isArray(data.lessonIds) || !Array.isArray(data.weekIndices) ||
      !data.weekIndices.every(w => Number.isSafeInteger(w) && w > 0)) {
    throw new CampusError("教务未返回有效的学期课表。");
  }
  const weeks = data.weekIndices;
  const currentWeek = weeks.includes(data.currentWeek) ? data.currentWeek : null;
  if (!data.lessonIds.length && !data.lessons.length) {
    return { weeks, currentWeek, periods: [], courses: [], sessions: [] };
  }
  const [layout, detail] = await Promise.all([
    client.querySchedule("timetable-layout", { timeTableLayoutId: data.timeTableLayoutId }),
    client.querySchedule("datum", { lessonIds: data.lessonIds, studentId: null, stdPersonId: person, weekIndex: null }),
  ]);
  return { weeks, currentWeek, periods: periods(layout?.courseUnitList), ...timetableData(data, detail) };
});

export async function getTimetable(client: SchoolConnection, input: URLSearchParams, refresh = false): Promise<Timetable> {
  const { currentSemester, semesters, terms } = await readEntry(client, entry, refresh);
  const semester = input.get("semester") || currentSemester;
  if (!semesters.some(item => item.value === semester)) throw new CampusError("学期无效，请重新选择。", 400);
  const term = terms.find(t => String(t.id) === semester);
  if (!term?.startDate || !term.endDate) throw new CampusError("教务未提供该学期的起止日期。");
  const table = await readSemester(client, semester, refresh);
  return { semester, currentSemester, semesters, startDate: term.startDate, endDate: term.endDate, ...table };
}
