export const noticeOrigin = "https://jxyxbzzx.dlut.edu.cn";
const softwareOrigin = "https://ss.dlut.edu.cn";

function column(origin: string, path: string, section: string, label: string) {
  return { origin, url: origin + path, section, label };
}

export const sources = {
  campus: column(noticeOrigin, "/tzgg/kfqxq.htm", "1389", "校区通知"),
  courses: column(noticeOrigin, "/jxyxgl/xkgl.htm", "1156", "选课管理"),
  "ss-undergrad": column(softwareOrigin, "/rcpy/bkspy/bkstz.htm", "1261", "本科生通知"),
  "ss-undergrad-files": column(softwareOrigin, "/rcpy/bkspy/wjxz.htm", "1301", "本科生文件下载"),
  "ss-grad": column(softwareOrigin, "/rcpy/yjspy/yjstz.htm", "1321", "研究生通知"),
  "ss-grad-files": column(softwareOrigin, "/rcpy/yjspy/wjxz.htm", "1351", "研究生文件下载"),
  "ss-events": column(softwareOrigin, "/rcpy/cxsj/hdtz.htm", "1371", "活动通知"),
  "ss-results": column(softwareOrigin, "/rcpy/cxsj/sscg.htm", "1381", "赛事成果"),
} as const;

export type Source = keyof typeof sources;
export const sourceIds = Object.keys(sources) as Source[];
export type Filter = "all" | "software" | Source;

export function isSource(value: unknown): value is Source {
  return typeof value === "string" && Object.hasOwn(sources, value);
}

export function isSourceFilter(value: unknown): value is Source | "software" {
  return value === "software" || isSource(value);
}

export function isSoftware(source: Source) {
  return sources[source].origin === softwareOrigin;
}

export function sourceLabel(source: Source) {
  return (isSoftware(source) ? "软件学院 · " : "") + sources[source].label;
}

export function matchesSource(source: Source, filter: Filter) {
  return filter === "all" || (filter === "software" ? isSoftware(source) : source === filter);
}

export type Notice = {
  source: Source;
  title: string;
  date: string;
  url: string;
};

export type Feed = {
  source: Source;
  status: "ok" | "stale" | "unavailable";
  partial?: boolean;
  notices: Notice[];
};

export function noticePath(input: string) {
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.search) return null;
  const match = /^\/info\/(\d+)\/(\d+)\.htm$/.exec(url.pathname);
  if (!match) return null;
  const source = sourceIds.find(id => sources[id].origin === url.origin && sources[id].section === match[1]);
  return source ? `/notices/${source}/${match[2]}` : null;
}

export function noticeRef(source: string, id: string): { source: Source; id: string; url: string } | null {
  if (!isSource(source) || !/^\d+$/.test(id)) return null;
  const { origin, section } = sources[source];
  return { source, id, url: `${origin}/info/${section}/${id}.htm` };
}

export function noticeFromPath(path: string) {
  const match = /^\/notices\/([\w-]+)\/(\d+)$/.exec(path);
  return match && noticeRef(match[1], match[2]);
}

export function filterNotices(feeds: Feed[], filter: Filter, query: string) {
  const search = query.trim().toLowerCase();
  const urls = new Set<string>();
  const titles = new Set<string>();
  return feeds
    .filter(({ source }) => matchesSource(source, filter))
    .flatMap(({ notices }) => notices)
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter(({ title, date, url }) => {
      if (!title.toLowerCase().includes(search)) return false;
      const key = date + title;
      // 截短后相同的标题可能分别对应学术型和专业型等不同通知。
      if (urls.has(url) || (!title.endsWith("...") && titles.has(key))) return false;
      urls.add(url);
      titles.add(key);
      return true;
    });
}
