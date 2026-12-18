import assert from "node:assert/strict";
import { test } from "node:test";
import { courseStatus, groupOverlaps, slotsFor, weekDates, weekLabel } from "../frontend/src/lib/campus/week.ts";

const table = () => ({
  semester:"443", currentSemester:"443", semesters:[], startDate:"2026-08-31",endDate:"2027-01-10",
  weeks:[1,2,3,4,5,6], currentWeek:1, courses:[],periods:[{index:1,start:"08:00",end:"08:45"}],
  sessions:[{courseIndex:0,date:"2026-08-31",week:1,start:"08:00",end:"08:45",location:"示例校区",teachers:["甲","乙"]},
    {courseIndex:1,date:"2026-08-31",week:1,start:"08:00",end:"08:45",location:"示例校区",teachers:["丙"]}]
});

test("课表状态优先显示无需排课，其次未发布，最后免听", async () => {
  const course = { name:"示例课",code:"C1",classCode:"CLASS1",credits:2,teachers:[],published:true,exempt:false,needsSchedule:true };
  assert.equal(courseStatus(course), undefined);
  assert.equal(courseStatus({ ...course, exempt: true }), "免听");
  assert.equal(courseStatus({ ...course, exempt: true, published: false }), "排课未发布");
  assert.equal(courseStatus({ ...course, exempt: true, published: false, needsSchedule: false }), "无需排课");
});

test("按真实课次定位周一，跨年日期及非连续周次显示正确", async () => {
  const data = table();
  assert.deepEqual(weekDates(data, 18), [
    "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03",
  ]);
  const first = data.sessions[0];
  data.sessions = [
    first,
    { ...first, date: "2026-09-07", week: 2, teachers: ["乙", "甲"] },
    { ...first, date: "2026-09-21", week: 4 },
    { ...first, date: "2026-09-28", week: 5, teachers: ["丙"] },
    { ...first, date: "2026-10-10", week: 6, location: "临时教室" },
  ];
  assert.equal(slotsFor(data, 3).length, 0);
  assert.equal(slotsFor(data, 6)[0].day, 5);
  const all = slotsFor(data, null);
  assert.equal(all.length, 3);
  assert.equal(weekLabel(all[0].weeks), "1–2、4 周");
  assert.deepEqual(all[1].teachers, ["丙"]);
  assert.deepEqual(all[2].weeks, [6]);
});

test("重叠课次共用网格，连续节次独立显示，跨节次保留完整跨度", async () => {
  const data = table();
  const [first, second] = slotsFor(data, 1);
  const groups = groupOverlaps([
    { ...first, from: 0, to: 1 }, { ...second, from: 1, to: 2 }, { ...first, from: 3, to: 4 },
  ]);
  assert.deepEqual(groups.map(g => [g.from, g.to, g.slots.length]), [[0, 2, 2], [3, 4, 1]]);
});
