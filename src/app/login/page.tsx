import Link from "next/link";
import Header from "@/components/header";
import LoginForm from "./login-form";

export const metadata = { title: "统一登录" };

export default async function Login({ searchParams }: {
  searchParams: Promise<{ source?: string; q?: string; back?: string }>;
}) {
  const { source, q, back } = await searchParams;
  const params = new URLSearchParams();
  if (source === "campus" || source === "courses") params.set("source", source);
  if (typeof q === "string" && q) params.set("q", q);
  const home = typeof back === "string" && /^\/(courses|program|affairs)(\?|$)/.test(back)
    ? back : params.size ? `/?${params}` : "/";
  return (
    <>
      <Header>
        <Link href={home} className="flex items-center gap-1.5 text-sm font-medium text-brand">
          <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 12H4m6-6-6 6 6 6" />
          </svg>
          返回首页
        </Link>
      </Header>
      <main className="flex min-h-[calc(100svh-80px)] items-start justify-center bg-linear-to-b from-[#f1f6ff] to-white px-4 pt-[clamp(40px,11vh,126px)] pb-14">
        <LoginForm home={home} />
      </main>
    </>
  );
}
