import { sources } from "@/lib/notices/feed";

export const studentHome = "http://jxgl.dlut.edu.cn/student/home";
export const portalHome = "https://portal.dlut.edu.cn/tp/";

export const campusOriginals: Record<string, string> = {
  "/course-table": "http://jxgl.dlut.edu.cn/student/for-std/course-table",
  "/courses": "http://jxgl.dlut.edu.cn/student/for-std/lesson-search",
  "/program": "http://jxgl.dlut.edu.cn/student/for-std/program-completion-preview",
  "/affairs": "http://dutxg.dlut.edu.cn/",
  "/affairs-apps": "http://dutxg.dlut.edu.cn/#/index/xgApp",
  "/doors": "http://menjin.dlut.edu.cn/cser/static/menjin/index.html",
};

export const services = {
  timetable: { name: "我的课表", url: "/course-table" },
  notices: { name: "通知公告", url: sources.campus.url },
  management: { name: "选课管理", url: sources.courses.url },
  courses: { name: "全校开课查询", url: "/courses" },
  affairs: { name: "智慧学工", url: "/affairs" },
  affairsApps: { name: "学工应用", url: "/affairs-apps" },
  door: { name: "门禁", url: "/doors" },
};
