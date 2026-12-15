import { getArticle, type NoticeNode } from "./article.ts";
import { isSoftware, noticeRef } from "./feed.ts";
import { noticeIndex, pollInterval, type NoticeIndex } from "./index.ts";
import { getFeeds, getNoticeArchive } from "./server.ts";
import { bgeM3 } from "./embedding.ts";
import { searchWorker } from "../agent/worker-client.ts";
import { createModel, modelConfig } from "../agent/model.ts";
import { processEvents } from "../agent/proactive/delivery.ts";
import { pushStore } from "../agent/proactive/store.ts";

function plainText(node: NoticeNode): string {
  if (typeof node === "string") return node.replace(/\s+/g, " ");
  const text = node.children.map(plainText).join("");
  if (node.tag === "td" || node.tag === "th") return text.trim() + "\t";
  if (/^(br|hr|p|div|li|tr|h[2-6]|caption|blockquote|pre)$/.test(node.tag)) return text + "\n";
  return text;
}

export function createNoticeSync(index: NoticeIndex, readers = { getFeeds, getNoticeArchive, getArticle }) {
  let checking: Promise<Set<string>> | undefined;
  let archiving: Promise<void> | undefined;
  let filling: Promise<[void, void]> | undefined;
  let queue: string[] = [];
  const active = new Set<string>();

  async function worker() {
    while (queue.length) {
      const key = queue.shift()!;
      const [source, id] = key.split("/");
      const ref = noticeRef(source, id)!;
      active.add(key);
      try {
        const article = await readers.getArticle(ref).catch(() => null);
        if (!article || article.stale) {
          index.markStale(key);
          continue;
        }
        const text = article.body.map(plainText).join("").replace(/[ \t]*\n+/g, "\n").trim();
        // 软件学院会在列表中截短长标题，正文页保留全名。
        index.save(key, text, article.attachments.map(({ id, name }) => ({ id, name })),
          isSoftware(ref.source) ? article.title : undefined);
      } finally {
        active.delete(key);
      }
    }
  }

  function fill(keys: string[]) {
    queue = keys.filter(key => !active.has(key));
    return filling ??= Promise.all([worker(), worker()]).finally(() => { filling = undefined; });
  }

  async function archive(latest: Set<string>) {
    // 首屏正文和历史翻页并行，首页失败的正文留到下一轮重试。
    const [feeds] = await Promise.all([
      readers.getNoticeArchive(),
      fill(index.pending().filter(key => latest.has(key))),
    ]);
    index.merge(feeds, true);
    await fill(index.pending().filter(key => !latest.has(key)));
  }

  return async function sync(afterCheck?: () => void) {
    checking ??= readers.getFeeds().then(feeds => index.merge(feeds, false))
      .finally(() => { checking = undefined; });
    const latest = await checking.finally(afterCheck);
    if (index.archiveDue()) {
      archiving ??= archive(latest).finally(() => { archiving = undefined; });
      await archiving;
    } else {
      // 长时间回填期间仍按时检查首页，新公告排到未开始读取的旧公告之前。
      await fill(index.pending());
    }
  };
}

const local = globalThis as typeof globalThis & {
  dlutNoticeTimer?: NodeJS.Timeout;
  dlutNoticeTask?: Promise<void>;
  dlutPushTask?: Promise<void>;
  dlutPushAgain?: boolean;
};
export function analyzeNotices() {
  const config = modelConfig();
  if (!config) return;
  if (local.dlutPushTask) {
    local.dlutPushAgain=true;
    return local.dlutPushTask;
  }
  local.dlutPushTask=(async()=>{
    do {
      local.dlutPushAgain=false;
      await processEvents(pushStore(),noticeIndex(),createModel(config));
    } while (local.dlutPushAgain);
  })().catch(()=>console.warn("主动通知处理失败")).finally(()=>{local.dlutPushTask=undefined;});
  return local.dlutPushTask;
}

export function startNoticeSync() {
  if (local.dlutNoticeTimer || local.dlutNoticeTask) return local.dlutNoticeTask;
  const index = noticeIndex();
  const sync = createNoticeSync(index);
  // 首页缓存从收到响应起算，若按请求发起时间轮询会隔一轮才更新。
  function run() {
    const task = sync(() => {
      local.dlutNoticeTimer = setTimeout(run, pollInterval).unref();
    }).then(() => {
      if (bgeM3()) void searchWorker().run().catch(error => console.warn("向量同步线程失败", error.name));
      void analyzeNotices();
    }).catch(error => console.warn("公开通知索引同步失败", error)).finally(() => {
      if (local.dlutNoticeTask === task) local.dlutNoticeTask = undefined;
    });
    local.dlutNoticeTask = task;
    return task;
  }
  return run();
}
