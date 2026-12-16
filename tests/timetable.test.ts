import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../backend/runtime/lib/auth/cas.ts";
import { SchoolConnection, teaching, teachingLogin } from "../backend/runtime/lib/campus/connection.ts";
import { getTimetable } from "../backend/runtime/lib/campus/timetable.ts";
import { courseStatus, groupOverlaps, slotsFor, weekDates, weekLabel } from "../frontend/src/lib/campus/week.ts";

const entry = "/student/for-std/course-table";
const html = `<select name="allSemesters">
  <option value="461">2027春</option><option selected value="443">2026秋</option>
</select>
<script>
  var semesters = JSON.parse(
    '[{"id":443,"startDate":"2026-08-31","endDate":"2027-01-10","weekStartOnSunday":false},{"id":461,"startDate":"2027-03-01","endDate":"2027-07-11","weekStartOnSunday":false}]'
  );
  var bizTypeId = 2;
  data['stdPersonId'] = 1234567;
</script>`;
const weeks = Array.from({ length: 19 }, (_, i) => i + 1);
const lessonIds = [1, 2, 3, 4];
const lessons = lessonIds.map(id => ({
  id, code: "CLASS" + id, course: { code: "C" + id, nameZh: "示例课" + id, credits: 2 },
}));
const lessonList = lessonIds.map(id => ({ id, teacherAssignmentList: [{ name: "甲", code: "private" }] }));
const slot = {
  lessonId: 1, date: "2026-08-31", weekIndex: 1, weekday: 1, startTime: 800, endTime: 845,
  personName: "甲", personId: 9988776, room: { nameZh: "101", building: { nameZh: "示例楼", campus: { nameZh: "示例校区" } } },
};

function mockTeaching(page = html) {
  const calls = { entry: 0, data: 0, datum: 0 };
  const callback = teaching + teachingLogin;
  const client = new SchoolConnection(new CookieJar(), teaching, teachingLogin, async (input, init) => {
    const url = new URL(String(input));
    if (url.href === callback) return Response.redirect(login + "?service=" + encodeURIComponent(callback));
    if (url.origin === new URL(login).origin) return Response.redirect(callback + "?ticket=ST-local");
    if (url.searchParams.has("ticket")) return new Response("首页");
    assert.equal(url.origin, teaching);
    if (url.pathname === entry) {
      calls.entry++;
      return new Response(page);
    }
    if (url.pathname === entry + "/get-data") {
      calls.data++;
      const empty = url.searchParams.get("semesterId") === "461";
      assert.deepEqual(Object.fromEntries(url.searchParams), { bizTypeId: "2", semesterId: empty ? "461" : "443" });
      return Response.json({
        lessonIds: empty ? [] : lessonIds, lessons: empty ? [] : lessons, timeTableLayoutId: 3,
        weekIndices: weeks, currentWeek: empty ? -37 : 15, notAttendLessonIds: [],
        lessonId2Flag: empty ? {} : { 1: "publish", 2: "publish", 3: "noPublish", 4: "dontNeedSchedule" },
      });
    }
    assert.equal(init?.method, "POST");
    assert.match(new Headers(init.headers).get("content-type")!, /^application\/json/);
    const body = JSON.parse(String(init.body));
    if (url.pathname === "/student/ws/schedule-table/timetable-layout") {
      assert.deepEqual(body, { timeTableLayoutId: 3 });
      return Response.json({ result: { courseUnitList: [{ indexNo: 1, startTime: 800, endTime: 845 }] } });
    }
    assert.equal(url.pathname, "/student/ws/schedule-table/datum");
    calls.datum++;
    assert.deepEqual(body, { lessonIds, studentId: null, stdPersonId: 1234567, weekIndex: null });
    const scheduleList = [slot, { ...slot, personName: "乙" }, { ...slot, lessonId: 2 }, { ...slot, lessonId: 3 }];
    return Response.json({ result: { lessonList, scheduleList } });
  });
  return { calls, read: (params = "", refresh = false) => getTimetable(client, new URLSearchParams(params), refresh) };
}

test("课表状态优先显示无需排课，其次未发布，最后免听", async () => {
  const { courses } = await mockTeaching().read();
  const course = courses.find(item => item.code === "C1")!;
  assert.equal(courseStatus(course), undefined);
  assert.equal(courseStatus({ ...course, exempt: true }), "免听");
  assert.equal(courseStatus({ ...course, exempt: true, published: false }), "排课未发布");
  assert.equal(courseStatus({ ...course, exempt: true, published: false, needsSchedule: false }), "无需排课");
});

test("按教务当前身份查整学期，合并同节多教师，保留冲突教学班并过滤未发布排课", async () => {
  const { read } = mockTeaching();
  const table = await read("stdPersonId=999&studentId=999&lessonIds=999&weekIndex=2&bizTypeId=1");
  assert.equal(table.semester, "443");
  assert.equal(table.currentWeek, 15);
  assert.deepEqual(table.weeks, weeks);
  assert.deepEqual(table.periods, [{ index: 1, start: "08:00", end: "08:45" }]);
  assert.equal(table.courses.find(c => c.code === "C4")?.needsSchedule, false);
  assert.deepEqual(table.sessions.map(s => table.courses[s.courseIndex].classCode).sort(), ["CLASS1", "CLASS2"]);
  const merged = table.sessions.find(s => table.courses[s.courseIndex].code === "C1")!;
  assert.deepEqual(merged.teachers, ["甲", "乙"]);
  assert.deepEqual([merged.week, merged.date, merged.start, merged.end], [1, "2026-08-31", "08:00", "08:45"]);
  assert.match(merged.location, /示例楼.*101/);
  assert.doesNotMatch(JSON.stringify(table), /1234567|9988776|private|ST-local/);
});

test("学期切换保留教务默认项，空学期不请求排课，同一学期缓存合并并支持手动刷新", async () => {
  const { calls, read } = mockTeaching();
  const [first, same] = await Promise.all([read(), read("semester=443")]);
  assert.deepEqual(first, same);
  assert.deepEqual(calls, { entry: 1, data: 1, datum: 1 });
  const empty = await read("semester=461");
  assert.equal(empty.currentSemester, "443");
  assert.equal(empty.semester, "461");
  assert.equal(empty.startDate, "2027-03-01");
  assert.equal(empty.currentWeek, null);
  assert.deepEqual(empty.weeks, weeks);
  assert.deepEqual(empty.courses, []);
  assert.deepEqual(empty.sessions, []);
  assert.deepEqual(await read(), first);
  assert.deepEqual(calls, { entry: 1, data: 2, datum: 1 });
  await read("semester=443", true);
  assert.deepEqual(calls, { entry: 2, data: 3, datum: 2 });
});

test("拒绝非教务学期及缺少本人身份的课表页", async () => {
  const { read, calls } = mockTeaching();
  await assert.rejects(read("semester=999"), { status: 400 });
  assert.equal(calls.data, 0);
  const missing = mockTeaching(html.replace("data['stdPersonId'] = 1234567;", ""));
  await assert.rejects(missing.read("stdPersonId=999"), { status: 502 });
  assert.equal(missing.calls.datum, 0);
});

test("按真实课次定位周一，跨年日期及非连续周次显示正确", async () => {
  const table = await mockTeaching().read();
  assert.deepEqual(weekDates(table, 18), [
    "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03",
  ]);
  const first = table.sessions[0];
  table.sessions = [
    first,
    { ...first, date: "2026-09-07", week: 2, teachers: ["乙", "甲"] },
    { ...first, date: "2026-09-21", week: 4 },
    { ...first, date: "2026-09-28", week: 5, teachers: ["丙"] },
    { ...first, date: "2026-10-10", week: 6, location: "临时教室" },
  ];
  assert.equal(slotsFor(table, 3).length, 0);
  assert.equal(slotsFor(table, 6)[0].day, 5);
  const all = slotsFor(table, null);
  assert.equal(all.length, 3);
  assert.equal(weekLabel(all[0].weeks), "1–2、4 周");
  assert.deepEqual(all[1].teachers, ["丙"]);
  assert.deepEqual(all[2].weeks, [6]);
});

test("重叠课次共用网格，连续节次独立显示，跨节次保留完整跨度", async () => {
  const table = await mockTeaching().read();
  const [first, second] = slotsFor(table, 1);
  const groups = groupOverlaps([
    { ...first, from: 0, to: 1 }, { ...second, from: 1, to: 2 }, { ...first, from: 3, to: 4 },
  ]);
  assert.deepEqual(groups.map(g => [g.from, g.to, g.slots.length]), [[0, 2, 2], [3, 4, 1]]);
});
