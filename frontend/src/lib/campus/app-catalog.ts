import type { AffairsApp, AffairsApps } from "./affairs-apps.ts";

export function appAccess(app: AffairsApp, now: number) {
  if (!app.window) return { url: app.url, next: null, state: "open" } as const;
  const start = Date.parse(app.window.start);
  const end = Date.parse(app.window.end);
  if (now < start) return { url: null, next: start, state: "early" } as const;
  if (now > end) return { url: null, next: null, state: "late" } as const;
  return { url: app.url, next: end + 1, state: "open" } as const;
}

export function filterApps(groups: AffairsApps["groups"], scope: "all" | "favorites", category: string, query: string) {
  const apps = groups.flatMap(group => group.apps);
  const search = query.trim().toLowerCase();
  const visible = groups.filter(group => !category || group.id === category).map(group => ({
    ...group,
    apps: group.apps.filter(app => (scope === "all" || app.favorite) && app.name.toLowerCase().includes(search)),
  })).filter(group => group.apps.length);
  return { total: apps.length, favorites: apps.filter(app => app.favorite).length, visible };
}
