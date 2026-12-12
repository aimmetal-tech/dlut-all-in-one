export const sources = {
  campus: { label: "校区通知", url: "https://jxyxbzzx.dlut.edu.cn/tzgg/kfqxq.htm" },
  courses: { label: "选课管理", url: "https://jxyxbzzx.dlut.edu.cn/jxyxgl/xkgl.htm" },
} as const;

export type Source = keyof typeof sources;
export type Filter = "all" | Source;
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

export const noticeOrigin = new URL(sources.campus.url).origin;
const sections = { campus: "1389", courses: "1156" } as const;

export function noticePath(input: string) {
  const url = URL.parse(input);
  if (!url || url.origin !== noticeOrigin || url.username || url.password || url.search) return null;
  const match = /^\/info\/(1389|1156)\/(\d+)\.htm$/.exec(url.pathname);
  if (!match) return null;
  return `/notices/${match[1] === sections.campus ? "campus" : "courses"}/${match[2]}`;
}

export function noticeRef(source: string, id: string): { source: Source; id: string; url: string } | null {
  if ((source !== "campus" && source !== "courses") || !/^\d+$/.test(id)) return null;
  return { source, id, url: `${noticeOrigin}/info/${sections[source]}/${id}.htm` };
}

export function filterNotices(feeds: Feed[], filter: Filter, query: string) {
  const search = query.trim().toLowerCase();
  const urls = new Set<string>();
  const titles = new Set<string>();
  return feeds
    .filter(({ source }) => filter === "all" || filter === source)
    .flatMap(({ notices }) => notices)
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter(({ title, date, url }) => {
      if (!title.toLowerCase().includes(search)) return false;
      const key = date + title;
      if (urls.has(url) || titles.has(key)) return false;
      urls.add(url);
      titles.add(key);
      return true;
    });
}
