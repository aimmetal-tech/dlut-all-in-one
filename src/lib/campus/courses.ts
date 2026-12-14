import { load } from "cheerio";
import { cachedRead } from "./cache.ts";
import { CampusError, type SchoolConnection } from "./connection.ts";
import { invalidCreditRange, keywordLimit, type CourseInput } from "./course-query.ts";
import type { Catalog, CoursePage, FilterName, Meeting, Offering } from "./types.ts";

const selectIds = {
  semester: "semester", campus: "campusAssoc", level: "bizTypeId", type: "courseTypeAssoc",
  nature: "compulsorys", weekday: "weekIndexs", period: "courseIndexs",
  language: "teachLangAssoc", exam: "examModeAssoc", grade: "grade",
} as const;
const params = {
  campus: "campusAssoc", level: "bizTypeAssoc", type: "courseTypeAssoc",
  department: "openDepartmentAssocs", nature: "compulsory", weekday: "weekIndexs",
  period: "courseIndexs", language: "teachLangAssoc", exam: "examModeAssoc", grade: "grades",
} as const satisfies Record<Exclude<FilterName, "semester">, string>;
const textParams = {
  name: "courseNameZhLike", code: "courseCodeLike", classCode: "codeLike", className: "nameZhLike",
  minCredits: "creditsGte", maxCredits: "creditsLte", room: "roomNameLike",
} satisfies Record<CourseInput, string>;

type Department = { id: number; nameZh: string; code: string };

export function parseCatalog(html: string, departments: Department[]): Catalog {
  const $ = load(html);
  const options = {} as Catalog;
  for (const [key, id] of Object.entries(selectIds)) {
    options[key as FilterName] = $(`#${id} option`).toArray()
      .map(el => ({ value: $(el).attr("value") ?? "", label: $(el).text().trim() }))
      .filter(item => item.value !== "");
  }
  options.current = String($("#semester").val() ?? "");
  options.defaultLevel = String($("#bizTypeId").val() ?? "");
  if (!options.current || !options.defaultLevel || !options.campus.length) {
    throw new CampusError("教务未返回可用的开课查询表单。");
  }
  options.department = departments.map(d => ({ value: String(d.id), label: `${d.code} · ${d.nameZh}` }));
  return options;
}

export function queryParameters(input: URLSearchParams, options: Catalog) {
  const page = Number(input.get("page") || 1);
  const semester = input.get("semester") || options.current;
  const level = input.get("level") || options.defaultLevel;
  if (!Number.isSafeInteger(page) || page < 1 || !/^\d+$/.test(semester) ||
      !options.semester.some(o => o.value === semester)) throw new CampusError("学期或页码无效。", 400);
  const query = new URLSearchParams({ queryPage__: `${page},20` });
  for (const [key, param] of Object.entries(params)) {
    const value = key === "level" ? level : input.get(key);
    if (!value) continue;
    if (!options[key as FilterName].some(o => o.value === value)) throw new CampusError("筛选项已失效，请重置查询。", 400);
    query.set(param, value);
  }
  for (const [key, param] of Object.entries(textParams)) {
    const value = input.get(key)?.trim();
    if (!value) continue;
    if (value.length > keywordLimit || (key.endsWith("Credits") && !/^\d+(\.\d+)?$/.test(value))) {
      throw new CampusError("请检查关键词长度和学分范围。", 400);
    }
    query.set(param, value);
  }
  if (invalidCreditRange(query.get(textParams.minCredits), query.get(textParams.maxCredits))) {
    throw new CampusError("最低学分不能高于最高学分。", 400);
  }
  return { semester, level, query };
}

type Named = { nameZh: string };
type RawLesson = {
  id: number; code: string; nameZh: string; course: Named & { code: string; credits: number };
  teacherAssignmentStr?: string; teacherAssignmentList?: { teacher?: Named; person?: Named }[];
  openDepartment: Named; courseType: Named; campus?: Named; examMode?: Named; teachLang?: Named;
  requiredPeriodInfo: { total: number }; compulsorysStr: string;
  scheduleText?: { dateTimePlaceText?: { textZh?: string; text?: string } };
};

function meeting(text: string): Meeting {
  const parts = /^(.+?周.*?)\s+(周[一二三四五六日天])\s+(\S+节)(?:\s+(.+))?$/.exec(text);
  if (!parts) return { text };
  const [, weeks, weekday, periods, location] = parts;
  return { text, weeks, weekday, periods, location };
}

function offering(row: RawLesson): Offering {
  if (!row.course?.code || !row.course.nameZh || !row.code || !Number.isFinite(row.course.credits)) {
    throw new CampusError("教务返回的课程缺少代码、名称或学分。");
  }
  const schedule = row.scheduleText?.dateTimePlaceText;
  const names = (row.teacherAssignmentStr || "").split(/[,，;；]/)
    .map(name => name.replace(/[（(][^()（）]*[）)]\s*$/, "").trim()).filter(Boolean);
  const fallback = row.teacherAssignmentList?.map(t => t.teacher?.nameZh || t.person?.nameZh)
    .filter((name): name is string => !!name) ?? [];
  return {
    id: row.id, courseCode: row.course.code, courseName: row.course.nameZh,
    classCode: row.code, className: row.nameZh, credits: row.course.credits,
    teachers: [...new Set(names.length ? names : fallback)], campus: row.campus?.nameZh || "",
    department: row.openDepartment.nameZh, hours: row.requiredPeriodInfo.total,
    type: row.courseType.nameZh, nature: row.compulsorysStr, exam: row.examMode?.nameZh || "",
    language: row.teachLang?.nameZh || "",
    meetings: (schedule?.textZh || schedule?.text || "").split(/[;；\n]+/).map(line => line.trim()).filter(Boolean).map(meeting),
  };
}

export function parseLessons(result: {
  data: RawLesson[];
  _page_: { currentPage: number; totalPages: number; totalRows: number; rowsPerPage: number };
}) {
  const p = result._page_;
  if (!Array.isArray(result.data) || !p || !Number.isInteger(p.totalRows) || !Number.isInteger(p.totalPages)) {
    throw new CampusError("教务未返回有效的课程分页数据。");
  }
  return {
    total: p.totalRows, pages: p.totalPages, page: p.currentPage, pageSize: p.rowsPerPage,
    offerings: result.data.map(offering),
  };
}

const readCatalog = cachedRead(10 * 60_000, 1, async (client, path) => {
  const [entry, departments] = await Promise.all([
    client.get(path),
    client.get("/student/ws/select-department/departments/getAllByIsOpenCourse", true),
  ]);
  const id = /^\/student\/for-std\/lesson-search\/index\/(\d+)$/.exec(entry.url.pathname)?.[1];
  if (!id) throw new CampusError("未能确定当前登录账号的开课查询入口。");
  const options = parseCatalog(await entry.response.text(), await departments.response.json());
  return { id, options };
});

const readLessons = cachedRead(5 * 60_000, 64, async (client, path) => {
  const { response } = await client.get(path, true);
  return parseLessons(await response.json());
});

export async function searchCourses(client: SchoolConnection, input: URLSearchParams, refresh = false): Promise<CoursePage> {
  const { id, options } = await readCatalog(client, "/student/for-std/lesson-search", refresh);
  const { semester, level, query } = queryParameters(input, options);
  const path = `/student/for-std/lesson-search/semester/${semester}/search/${id}?${query}`;
  return { semester, level, options, ...await readLessons(client, path, refresh) };
}
