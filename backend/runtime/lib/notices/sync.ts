import { getArticle, type NoticeNode } from "./article.ts";
import { isSoftware, noticeRef } from "./feed.ts";
import { noticeIndex, pollInterval, type NoticeIndex } from "./index.ts";
import { getFeeds, getNoticeArchive } from "./server.ts";
import { bgeM3 } from "./embedding.ts";
import { compileWiki } from "../agent/wiki.ts";
import { archiveFiles } from "./archive.ts";
import { drain, type Job } from "./jobs.ts";
import { syncVectors } from "./vectors.ts";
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

export function createNoticeSync(index: NoticeIndex, readers = { getFeeds, getNoticeArchive, getArticle }, changed?:()=>void) {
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
          await index.markStale(key);
          continue;
        }
        const text = article.body.map(plainText).join("").replace(/[ \t]*\n+/g, "\n").trim();
        // 软件学院会在列表中截短长标题，正文页保留全名。
        await index.save(key, text, article.attachments,
          isSoftware(ref.source) ? article.title : undefined);
        changed?.();
      } finally {
        active.delete(key);
      }
    }
  }

  function fill(keys: string[]) {
    queue = [...new Set([...keys,...queue])].filter(key => !active.has(key));
    return filling ??= Promise.all([worker(), worker()]).finally(() => { filling = undefined; });
  }

  async function archive(latest: Set<string>) {
    // 首屏正文和历史翻页并行，首页失败的正文留到下一轮重试。
    const [feeds] = await Promise.all([
      readers.getNoticeArchive(),
      fill((await index.pending()).filter(key => latest.has(key))),
    ]);
    await index.merge(feeds, true);
    await fill((await index.pending()).filter(key => !latest.has(key)));
  }

  return async function sync(afterCheck?: () => void) {
    checking ??= readers.getFeeds().then(feeds => index.merge(feeds, false))
      .finally(() => { checking = undefined; });
    const latest = await checking.finally(afterCheck);
    changed?.();
    if (await index.archiveDue()) {
      archiving ??= archive(latest).finally(() => { archiving = undefined; });
      if (filling) await fill((await index.pending()).filter(key=>latest.has(key)));
      await archiving;
    } else {
      // 长时间回填期间仍按时检查首页，新公告排到未开始读取的旧公告之前。
      await fill(await index.pending());
    }
  };
}

const local = globalThis as typeof globalThis & {
  dlutNoticeTimer?: NodeJS.Timeout;
  dlutNoticeTask?: Promise<void>;
  dlutPushTask?: Promise<void>;
  dlutPushAgain?: boolean;
  dlutRetryTimer?:NodeJS.Timeout;
  dlutQueues?:Map<string,Promise<void>>;
};
// An API process never owns polling or the job queue.
let wake: (() => void) | undefined;
export function externalScheduler(notify: () => void) { wake = notify; }

export function analyzeNotices() {
  if (wake) { wake(); return; }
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

export function runQueues(index:NoticeIndex) {
  const queues=local.dlutQueues??=new Map();
  const config=modelConfig(), client=bgeM3();
  function start(task:Job["task"],handle:(job:Job)=>Promise<void>){
    if(queues.has(task))return;
    queues.set(task,drain(index.db,task,handle).catch(()=>console.warn("后台队列暂时不可用",task)).finally(()=>queues.delete(task)));
  }
  start("archive",job=>archiveFiles(index.db,job));
  if(config) start("events",async job=>{
    await processEvents(pushStore(),index,createModel(config),Date.now(),job);
  });
  if(config) start("wiki",job=>compileWiki(index,job,createModel(config)));
  if(client) start("vectors",async job=>{await syncVectors(index.db,client,undefined,job.key);});
}

export function startNoticeSync() {
  if (wake) {
    // The Worker owns ingestion. The chat tool can still wait on cold start.
    return (async () => {
      for (let n=0;n<60;n++){
        if(await noticeIndex().hasContent()) return;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    })();
  }
  if (local.dlutNoticeTimer || local.dlutNoticeTask) return local.dlutNoticeTask;
  const index = noticeIndex();
  local.dlutRetryTimer??=setInterval(()=>runQueues(index),60_000).unref();
  const sync = createNoticeSync(index,undefined,()=>runQueues(index));
  // 首页缓存从收到响应起算，若按请求发起时间轮询会隔一轮才更新。
  function run() {
    const task = sync(() => {
      local.dlutNoticeTimer = setTimeout(run, pollInterval).unref();
    }).then(() => {
      runQueues(index);
      void analyzeNotices();
    }).catch(error => console.warn("公开通知索引同步失败", error.name)).finally(() => {
      if (local.dlutNoticeTask === task) local.dlutNoticeTask = undefined;
    });
    local.dlutNoticeTask = task;
    return task;
  }
  return run();
}
