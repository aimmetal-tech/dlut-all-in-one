import Link from "next/link";
import LoginForm from "./login-form";

export const metadata = { title: "统一登录" };

export default async function Login({ searchParams }: {
  searchParams: Promise<{ source?: string; q?: string; back?: string }>;
}) {
  const { source, q, back } = await searchParams;
  const params = new URLSearchParams();
  if (source === "campus" || source === "courses") params.set("source", source);
  if (typeof q === "string" && q) params.set("q", q);
  const home = typeof back === "string" && /^\/(course-table|courses|program|affairs|affairs-apps|doors)(\?|$)/.test(back)
    ? back : params.size ? `/?${params}` : "/";
  return (
    <div className="mx-auto w-full max-w-[420px] pt-4 sm:pt-[min(9vh,100px)]">
      <Link href={home} className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted hover:text-brand">
        <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 12H4m6-6-6 6 6 6" />
        </svg>
        {home.startsWith("/?") || home === "/" ? "返回首页" : "返回上一页"}
      </Link>
      <LoginForm home={home} />
    </div>
  );
}
