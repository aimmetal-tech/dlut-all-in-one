import Link from "next/link";
import { AccessCard, Announcements, Books, Calendar, Clipboard, Graduation } from "./service-art";
import { services } from "./service-links";

const shortcuts: { name: string; url: string; art: typeof Books; color: string; compactName?: string }[] = [
  { ...services.timetable, art: Calendar, color: "sky" },
  { ...services.notices, art: Announcements, color: "blue" },
  { ...services.management, art: Books, color: "jade" },
  { ...services.courses, art: Clipboard, color: "gold", compactName: "开课查询" },
  { ...services.affairs, art: Graduation, color: "violet" },
  { ...services.door, art: AccessCard, color: "rose" },
];

export default function Services() {
  return (
    <section aria-labelledby="services" className="surface services-panel">
      <h2 className="section-title" id="services">常用服务</h2>
      <div className="shortcuts">
        {shortcuts.map(({ url, name, art: Art, color, compactName }) => {
          const external = !url.startsWith("/");
          return (
            <Link key={url} href={url} aria-label={name} className={`shortcut shortcut-${color}`}
              {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
              <span className="shortcut-art" aria-hidden><Art /></span>
              <span className="shortcut-label">{compactName ? (
                <><span className="full-label">{name}</span><span className="compact-label">{compactName}</span></>
              ) : name}</span>
              <span className="shortcut-arrow" aria-hidden>
                <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
                  <path d={external ? "M5 19 18 6m-10 0h10v10" : "M3 12h17m-7-7 7 7-7 7"} />
                </svg>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
