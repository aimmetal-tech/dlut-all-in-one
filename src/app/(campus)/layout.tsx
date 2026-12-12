import Link from "next/link";
import Header from "@/components/header";
import { CampusTabs } from "./shared";

export const dynamic = "force-dynamic";

export default function CampusLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Header>
        <Link href="/" className="text-sm font-semibold text-brand hover:underline">← 返回首页</Link>
      </Header>
      <main className="container-page pt-5 pb-16 sm:pt-7">
        <CampusTabs />
        {children}
      </main>
    </>
  );
}
