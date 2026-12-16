export type StudentProfile = { name: string; studentNumber: string };

export type Choice = { value: string; label: string };
export const filters = {
  semester: "学期",
  campus: "校区",
  level: "培养层次",
  department: "开课单位",
  type: "课程类型",
  nature: "修读性质",
  weekday: "星期",
  period: "节次",
  language: "授课语言",
  exam: "考核方式",
  grade: "年级",
} as const;
export type FilterName = keyof typeof filters;
export type Catalog = Record<FilterName, Choice[]> & { current: string; defaultLevel: string };

export type Meeting = {
  text: string;
  weeks?: string;
  weekday?: string;
  periods?: string;
  location?: string;
};

export type Offering = {
  id: number;
  courseCode: string;
  courseName: string;
  classCode: string;
  className: string;
  teachers: string[];
  department: string;
  credits: number;
  campus: string;
  type: string;
  nature: string;
  hours: number;
  language: string;
  exam: string;
  meetings: Meeting[];
};

export type CoursePage = {
  options: Catalog;
  semester: string;
  level: string;
  total: number;
  page: number;
  pages: number;
  pageSize: number;
  offerings: Offering[];
};

export const statusLabels = {
  PASSED: "通过", FAILED: "不通过", TAKING: "在读", UNREPAIRED: "未修",
};
export type CourseState = keyof typeof statusLabels;
export type PlanCourse = {
  code: string;
  name: string;
  credits: number;
  required: boolean;
  terms: string[];
  state: CourseState;
  outsidePlan?: true;
};

export type Progress = {
  earned: number;
  outsideEarned?: number;
  required: number;
  taking: number;
};

export type Module = Progress & {
  name: string;
  passed: boolean;
  courses: PlanCourse[];
  children: Module[];
};

export type Program = Progress & { modules: Module[] };

export type TimetableCourse = {
  name: string;
  code: string;
  classCode: string;
  credits: number;
  teachers: string[];
  published: boolean;
  exempt: boolean;
  needsSchedule: boolean;
};

export type ClassSession = {
  courseIndex: number;
  week: number;
  date: string;
  start: string;
  end: string;
  location: string;
  teachers: string[];
};

export type Timetable = {
  semesters: Choice[];
  semester: string;
  currentSemester: string;
  startDate: string;
  endDate: string;
  weeks: number[];
  currentWeek: number | null;
  periods: { index: number; start: string; end: string }[];
  courses: TimetableCourse[];
  sessions: ClassSession[];
};
