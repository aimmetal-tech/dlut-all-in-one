import { isSoftware, noticeRef, sourceIds, type Feed } from "../frontend/src/lib/notices/feed.ts";
import type { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";

// 让原有校区、选课测试使用完整归档，且不引入会命中测试问题的关键词。
export async function seedSoftware(index: NoticeIndex) {
  const feeds: Feed[] = sourceIds.filter(isSoftware).map(source => ({
    source, status: "ok", notices: [
      { source, title: "往期资料", date: "2015-01-01", url: noticeRef(source, "1")!.url },
    ],
  }));
  for (const key of await index.merge(feeds, true)) await index.save(key, "归档", []);
}
