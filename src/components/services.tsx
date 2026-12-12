import Link from "next/link";
import { sources } from "@/lib/notices/feed";
import { AccessCard, Announcements, Books, Clipboard, Graduation } from "./service-art";

const services = [
  { name: "通知公告", url: sources.campus.url, art: Announcements, tone: "bg-[#edf4ff] text-[#2055b3]" },
  { name: "选课管理", url: sources.courses.url, art: Books, tone: "bg-[#e7f8f5] text-[#08786e]" },
  { name: "全校开课查询", url: "/courses", art: Clipboard, tone: "bg-[#fff4e6] text-[#aa580d]" },
  { name: "智慧学工", url: "/affairs", art: Graduation, tone: "bg-[#f2efff] text-[#6248b7]" },
];

const door = {
  name: "门禁", url: "http://menjin.dlut.edu.cn/", art: AccessCard, tone: "bg-[#ffedf1] text-[#b53d61]",
};

function ServiceCard({ name, url, art: Art, tone }: (typeof services)[number]) {
  const external = !url.startsWith("/");
  return (
    <Link href={url} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={`group relative isolate flex h-24 flex-col items-start justify-center gap-2.5 overflow-hidden rounded-2xl px-4 transition hover:brightness-[.98] sm:h-[122px] sm:gap-4 sm:px-5 lg:px-4 xl:px-5 ${tone}`}>
      <span className="text-[15px] font-bold text-ink sm:text-lg lg:text-base xl:text-[17px]">{name}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] sm:size-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d={external ? "M5 19 18 6m-10 0h10v10" : "M3 12h17m-7-7 7 7-7 7"} />
      </svg>
      <div aria-hidden="true" className={`absolute right-0 bottom-0 -z-10 max-w-[104px] origin-bottom-right transition-transform duration-300 motion-safe:group-hover:scale-105 sm:max-w-[132px] lg:max-w-[112px] ${url === "/courses" ? "w-[42%] max-[380px]:w-[36%] lg:w-[38%]" : "w-[52%]"}`}>
        <Art />
      </div>
    </Link>
  );
}

export default function Services() {
  return (
    <div className="grid gap-y-7 lg:grid-cols-5 lg:gap-x-4 xl:gap-x-5">
      <section aria-labelledby="services" className="lg:col-span-4">
        <div className="flex flex-wrap items-center justify-between gap-2 lg:justify-start lg:gap-6">
          <h2 className="section-title" id="services">常用服务</h2>
          <div className="flex items-center gap-3 text-[13px] font-medium text-brand sm:gap-5 sm:text-[15px]">
            <Link className="hover:underline" href="/program">培养方案完成情况</Link>
            <span aria-hidden="true" className="h-3.5 w-px bg-line" />
            <a className="hover:underline" href="http://jxgl.dlut.edu.cn/student/home" target="_blank" rel="noopener noreferrer">学生选课 ↗</a>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3 sm:mt-5 sm:gap-4 lg:grid-cols-4 xl:gap-5">
          {services.map(service => <ServiceCard key={service.name} {...service} />)}
        </div>
      </section>
      <section aria-labelledby="personal-life">
        <h2 className="section-title mb-4 sm:mb-5" id="personal-life">个人生活</h2>
        <ServiceCard {...door} />
      </section>
    </div>
  );
}
