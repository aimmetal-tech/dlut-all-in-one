import { sources } from "@/lib/notices/feed";
import { Announcements, Books, Clipboard, Graduation } from "./service-art";

const services = [
  { name: "通知公告", url: sources.campus.url, art: Announcements, tone: "bg-[#edf4ff] text-[#2055b3]" },
  { name: "选课管理", url: sources.courses.url, art: Books, tone: "bg-[#e7f8f5] text-[#08786e]" },
  { name: "学生选课", url: "http://jxgl.dlut.edu.cn/student/home", art: Clipboard, tone: "bg-[#fff4e6] text-[#aa580d]" },
  { name: "智慧学工", url: "https://portal.dlut.edu.cn/tp/", art: Graduation, tone: "bg-[#f2efff] text-[#6248b7]" },
];

export default function Services() {
  return (
    <section aria-labelledby="services">
      <h2 className="section-title" id="services">常用服务</h2>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:mt-5 sm:gap-4 lg:grid-cols-4 lg:gap-5">
        {services.map(({ name, url, art: Art, tone }) => (
          <a key={name} href={url} target="_blank" rel="noopener noreferrer"
            className={`group relative isolate flex h-24 flex-col items-start justify-center gap-2.5 overflow-hidden rounded-2xl px-4 transition hover:brightness-[.98] sm:h-[126px] sm:gap-4 sm:px-6 ${tone}`}>
            <span className="text-[15px] font-bold text-ink sm:text-lg">{name}</span>
            <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] sm:size-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 19 18 6m-10 0h10v10" />
            </svg>
            <div aria-hidden="true" className="absolute -right-1 bottom-0 -z-10 w-[52%] max-w-[136px] origin-bottom-right transition-transform duration-300 motion-safe:group-hover:scale-105 sm:right-0">
              <Art />
            </div>
          </a>
        ))}
      </div>
    </section>
  );
}
