import { Suspense } from "react";
import Header from "@/components/header";
import Account from "@/components/account";
import Services from "@/components/services";
import NoticeBoard from "@/components/notice-board";
import { getFeeds } from "@/lib/notices/server";

export const dynamic = "force-dynamic";

async function Notifications() {
  return <NoticeBoard feeds={await getFeeds()} />;
}

export default function Home() {
  return (
    <>
      <Header><Account /></Header>
      <main className="container-page pt-7 pb-14 sm:pt-10">
        <h1 className="sr-only">大连理工大学开发区校区工具箱</h1>
        <Services />
        <section className="mt-9 sm:mt-12" aria-labelledby="notices">
          <Suspense fallback={
            <>
              <h2 className="section-title" id="notices">最新通知</h2>
              <p className="py-12 text-center text-sm text-muted" role="status">正在加载通知…</p>
            </>
          }>
            <Notifications />
          </Suspense>
        </section>
      </main>
    </>
  );
}
