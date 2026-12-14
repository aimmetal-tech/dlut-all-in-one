import { load } from "cheerio";
import { isSoftware, noticePath, sourceIds, sources, type Feed, type Notice, type Source } from "./feed.ts";

function parsePage(html: string, source: Source, base: URL) {
  const $ = load(html);
  const notices: Notice[] = [];
  const software = isSoftware(source);
  const rows = $(software ? "section .item" : ".l_text-wrapper_3");
  rows.each((_, row) => {
    const anchor = $(row).find(software ? "a[href]" : ".l_text_21 a[href]").first();
    const title = (software ? anchor.find("h2") : anchor).text().replace(/\s+/g, " ").trim();
    const url = URL.parse(anchor.attr("href") ?? "", base);
    // 学院列表把年月和日期拆成 2026-12<span>04</span>。
    const match = software
      ? /^(\d{4})-(\d{2})\s*(\d{2})$/.exec(anchor.find(".date").text().trim())
      : /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec($(row).find(".l_text_22").text().trim());
    if (!title || !match || !url) return;
    // 两条研究生招生考试通知直接链接到学校微信公众号。
    if (!noticePath(url.href)?.startsWith(`/notices/${source}/`) && !/^https:\/\/mp\.weixin\.qq\.com\/s\/[\w-]+$/.test(url.href)) return;
    const [, year, month, day] = match;
    const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return;
    url.hash = "";
    notices.push({ source, title, date, url: url.href });
  });
  if (!notices.length) throw new Error("未找到有效的通知行");
  if (software && notices.length !== rows.length) throw new Error("软件学院通知列表不完整");
  // 学校将历史页倒序编号，首页“下页”链接里的数字就是历史页数。
  let history = 0;
  if (base.href === sources[source].url) {
    const prefix = base.href.replace(/\.htm$/, "/");
    $("a[href]").each((_, anchor) => {
      if (!/^(下页|2)$/.test($(anchor).text().trim())) return;
      const href = URL.parse($(anchor).attr("href")!, base)?.href;
      if (!href?.startsWith(prefix)) return;
      const match = /^([1-9]\d{0,2})\.htm$/.exec(href.slice(prefix.length));
      if (match) history = Number(match[1]);
    });
  }
  return { notices, history };
}

export function parseNotices(html: string, source: Source): Notice[] {
  return parsePage(html, source, new URL(sources[source].url)).notices;
}

export function createFeedReader(request: typeof fetch) {
  const cache = new Map<string, ReturnType<typeof parsePage> & { expires: number }>();
  const pending = new Map<string, Promise<Feed>>();
  const archives = new Map<Source, Promise<Feed>>();

  async function update(source: Source, url: string): Promise<Feed> {
    const previous = cache.get(url);
    const first = url === sources[source].url;
    try {
      const response = await request(url, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const page = parsePage(await response.text(), source, new URL(url));
      // 新通知会把原首页末条挤到历史页，提前刷新对应栏目，旧页仍可在失败时回退。
      if (first && previous && (previous.notices.length !== page.notices.length ||
          page.notices.some((item, index) => item.url !== previous.notices[index].url))) {
        const prefix = url.replace(/\.htm$/, "/");
        for (const [key, entry] of cache) {
          if (key.startsWith(prefix)) entry.expires = 0;
        }
      }
      const ttl = first ? 10 * 60_000 : 60 * 60_000;
      cache.set(url, { ...page, expires: Date.now() + ttl });
      return { source, status: "ok", notices: page.notices };
    } catch (error) {
      console.warn(`${sources[source].label}加载失败 ${url}`, error);
      return { source, status: previous ? "stale" : "unavailable", notices: previous?.notices ?? [] };
    }
  }

  function readPage(source: Source, url: string): Promise<Feed> {
    const entry = cache.get(url);
    if (entry && Date.now() < entry.expires) return Promise.resolve({ source, status: "ok", notices: entry.notices });
    const active = pending.get(url);
    if (active) return active;
    const task = update(source, url).finally(() => pending.delete(url));
    pending.set(url, task);
    return task;
  }

  async function collect(source: Source): Promise<Feed> {
    const url = sources[source].url;
    const first = await readPage(source, url);
    const result = { ...first, notices: [...first.notices] };
    const history = cache.get(url)?.history ?? 0;
    // 每个栏目最多同时读取两页。
    for (let n = history; n > 0; n -= 2) {
      const batch = n > 1 ? [n, n - 1] : [n];
      const pages = await Promise.all(batch.map(i => readPage(source, url.replace(/\.htm$/, `/${i}.htm`))));
      for (const page of pages) {
        result.notices.push(...page.notices);
        if (page.status === "stale") result.status = "stale";
        if (page.status === "unavailable") result.partial = true;
      }
    }
    return result;
  }

  return function read(source: Source, archive = false): Promise<Feed> {
    if (!archive) return readPage(source, sources[source].url);
    const active = archives.get(source);
    if (active) return active;
    const task = collect(source).finally(() => archives.delete(source));
    archives.set(source, task);
    return task;
  };
}

// 首页 Server Component 和历史列表接口共享同一组请求与缓存。
const local = globalThis as typeof globalThis & { dlutNotices?: ReturnType<typeof createFeedReader> };
const read = local.dlutNotices ??= createFeedReader(fetch);
export function getFeeds() {
  return Promise.all(sourceIds.map(source => read(source)));
}

export async function getNoticeArchive() {
  // 学院历史页集中在本科生通知，另一路依次读取其余五栏，避免同时请求十二页。
  const remaining = sourceIds.filter(id => isSoftware(id) && id !== "ss-undergrad");
  const other = async () => {
    const feeds = [];
    for (const id of remaining) feeds.push(await read(id, true));
    return feeds;
  };
  const [campus, courses, undergrad, rest] = await Promise.all([
    read("campus", true), read("courses", true), read("ss-undergrad", true), other(),
  ]);
  return [campus, courses, undergrad, ...rest];
}
