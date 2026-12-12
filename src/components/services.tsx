import Link from "next/link";
import { sources } from "@/lib/notices/feed";
import { Announcements, Books, Clipboard, Graduation } from "./service-art";

const services = [
  { name: "通知公告", url: sources.campus.url, art: Announcements, tone: "bg-[#edf4ff] text-[#2055b3]" },
  { name: "选课管理", url: sources.courses.url, art: Books, tone: "bg-[#e7f8f5] text-[#08786e]" },
  { name: "全校开课查询", url: "/courses", art: Clipboard, tone: "bg-[#fff4e6] text-[#aa580d]" },
  { name: "智慧学工", url: "/affairs", art: Graduation, tone: "bg-[#f2efff] text-[#6248b7]" },
];

export default function Services() {
  return (
    <section aria-labelledby="services">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-title" id="services">常用服务</h2>
        <div className="flex items-center gap-3 text-[13px] font-medium text-brand sm:gap-5 sm:text-[15px]">
          <Link className="hover:underline" href="/program">培养方案完成情况</Link>
          <span aria-hidden="true" className="h-3.5 w-px bg-line" />
          <a className="hover:underline" href="http://jxgl.dlut.edu.cn/student/home" target="_blank" rel="noopener noreferrer">学生选课 ↗</a>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:mt-5 sm:gap-4 lg:grid-cols-4 lg:gap-5">
        {services.map(({ name, url, art: Art, tone }) => (
          <Link key={name} href={url} {...(url.startsWith("/") ? {} : { target: "_blank", rel: "noopener noreferrer" })}
            className={`group relative isolate flex h-24 flex-col items-start justify-center gap-2.5 overflow-hidden rounded-2xl px-4 transition hover:brightness-[.98] sm:h-[126px] sm:gap-4 sm:px-6 ${tone}`}>
            <span className="text-[15px] font-bold text-ink sm:text-lg">{name}</span>
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] sm:size-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d={url.startsWith("/") ? "M3 12h17m-7-7 7 7-7 7" : "M5 19 18 6m-10 0h10v10"} />
            </svg>
            <div aria-hidden="true" className={`absolute -right-1 bottom-0 -z-10 max-w-[136px] origin-bottom-right transition-transform duration-300 motion-safe:group-hover:scale-105 sm:right-0 ${url === "/courses" ? "w-[43%] max-[380px]:w-[36%] lg:max-xl:w-[39%]" : "w-[52%]"}`}>
              <Art />
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
