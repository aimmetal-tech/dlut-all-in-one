import { Suspense } from "react";
import Services from "@/components/services";
import NoticeBoard from "@/components/notice-board";
import { serverData } from "@/api/server";
import type { Feed } from "@/lib/notices/feed";

export const dynamic = "force-dynamic";

async function Notifications() {
  return <NoticeBoard feeds={await serverData<Feed[]>("notices") ?? []} />;
}

export default function Home() {
  return (
    <>
      <h1 className="sr-only">大连理工大学开发区校区工具箱</h1>
      <Services />
      <section className="surface notice-panel" id="notice-board" aria-labelledby="notices">
        <Suspense fallback={
          <>
            <h2 className="section-title" id="notices">最新通知</h2>
            <p className="py-12 text-center text-sm text-muted" role="status">正在加载通知…</p>
          </>
        }>
          <Notifications />
        </Suspense>
      </section>
    </>
  );
}
