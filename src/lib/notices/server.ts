import { load } from "cheerio";
import { sources, type Feed, type Notice, type Source } from "./feed.ts";

export function parseNotices(html: string, source: Source): Notice[] {
  const $ = load(html);
  const base = new URL(sources[source].url);
  const notices: Notice[] = [];
  $(".l_text-wrapper_3").each((_, row) => {
    const anchor = $(row).find(".l_text_21 a[href]").first();
    const title = anchor.text().replace(/\s+/g, " ").trim();
    const url = URL.parse(anchor.attr("href") ?? "", base);
    const match = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(
      $(row).find(".l_text_22").text().trim(),
    );
    if (!title || !match || !url || url.origin !== base.origin || !url.pathname.startsWith("/info/")) return;
    const [, year, month, day] = match;
    const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return;
    url.hash = "";
    notices.push({ source, title, date, url: url.href });
  });
  if (!notices.length) throw new Error("未找到有效的通知行");
  return notices;
}

const ttl = 10 * 60 * 1000;

export function createFeedReader(request: typeof fetch) {
  const cache = new Map<Source, { time: number; notices: Notice[] }>();
  const pending = new Map<Source, Promise<Feed>>();

  async function update(source: Source): Promise<Feed> {
    const previous = cache.get(source);
    try {
      const response = await request(sources[source].url, {
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const notices = parseNotices(await response.text(), source);
      cache.set(source, { time: Date.now(), notices });
      return { source, notices, status: "ok" };
    } catch (error) {
      console.warn(`${sources[source].label}加载失败`, error);
      return {
        source,
        notices: previous?.notices ?? [],
        status: previous ? "stale" : "unavailable",
      };
    } finally {
      pending.delete(source);
    }
  }

  return function read(source: Source): Promise<Feed> {
    const entry = cache.get(source);
    if (entry && Date.now() - entry.time < ttl) {
      return Promise.resolve({ source, status: "ok", notices: entry.notices });
    }
    const active = pending.get(source);
    if (active) return active;
    const task = update(source);
    pending.set(source, task);
    return task;
  };
}

const read = createFeedReader(fetch);
export function getFeeds() {
  return Promise.all([read("campus"), read("courses")]);
}
