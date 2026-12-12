import { sources } from "@/lib/notices/feed";

export const studentHome = "http://jxgl.dlut.edu.cn/student/home";
export const portalHome = "https://portal.dlut.edu.cn/tp/";
export const affairsAppsHome = "http://dutxg.dlut.edu.cn/#/index/xgApp";

export const services = {
  timetable: { name: "我的课表", url: "/course-table" },
  notices: { name: "通知公告", url: sources.campus.url },
  management: { name: "选课管理", url: sources.courses.url },
  courses: { name: "全校开课查询", url: "/courses" },
  affairs: { name: "智慧学工", url: "/affairs" },
  affairsApps: { name: "学工应用", url: "/affairs-apps" },
  door: { name: "门禁", url: "/doors" },
};
