import { load } from "cheerio";
import { cachedRead } from "./cache.ts";
import { CampusError, type SchoolConnection } from "./connection.ts";

type Bulletin = { GGBT: string; GGNR: string; SJ: string; FBSJ: string };
type Bulletins = { total: number; pageCount: number; list: Bulletin[] };
type Counters = { todoCount: number; applyCount: number; draftCount: number; waitReadCount: number };

export function parseCounters(counters: Counters) {
  const counts = [
    { label: "我的待办", value: counters.todoCount },
    { label: "我的申请", value: counters.applyCount },
    { label: "我的草稿", value: counters.draftCount },
    { label: "我的待阅", value: counters.waitReadCount },
  ];
  if (!counts.every(c => Number.isInteger(c.value))) {
    throw new CampusError("智慧学工没有返回有效的事项统计。");
  }
  return counts;
}

function parseBulletins(notices: Bulletins) {
  if (!Array.isArray(notices.list) || !Number.isInteger(notices.pageCount) || !Number.isInteger(notices.total)) {
    throw new CampusError("智慧学工没有返回有效的公告列表。");
  }
  return {
    pages: notices.pageCount, total: notices.total,
    notices: notices.list.map(n => {
      const $ = load(n.GGNR || "");
      $("script,style,iframe").remove();
      $("br").replaceWith("\n");
      $("p,li,div,tr").append("\n");
      return {
        title: n.GGBT, date: (n.SJ || n.FBSJ).slice(0, 10),
        text: $("body").text().replace(/\u00a0/g, " ").replace(/\n\s*\n/g, "\n").trim(),
      };
    }),
  };
}

async function readPanel<T>(client: SchoolConnection, path: string): Promise<T> {
  const { response } = await client.get(path, true);
  const result = await response.json();
  if (result.code !== 200 || !result.data) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
  return result.data;
}

const readNotices = cachedRead(2 * 60_000, 12, async (client, path) =>
  parseBulletins(await readPanel<Bulletins>(client, path)));
const readCounts = cachedRead(30_000, 1, async (client, path) =>
  parseCounters(await readPanel<Counters>(client, path)));

export async function getAffairs(client: SchoolConnection, query: URLSearchParams, refresh = false) {
  const page = Number(query.get("page") || 1);
  if (!Number.isSafeInteger(page) || page < 1) throw new CampusError("页码无效。", 400);
  const params = new URLSearchParams({
    pageNum: String(page), pageSize: "10", filterTime: "1", searchValue: "",
    timeCondition: "", selectedValue: "",
  });
  const [notices, counts] = await Promise.all([
    readNotices(client, `/api/zhxg-fwgl/zhxgTzggGgb/getTzggListByPageNum?${params}`, refresh),
    readCounts(client, "/api/sm-bpm-expansion/process/Audit/auditTabinfo/get", refresh),
  ]);
  return { ...notices, counts };
}
