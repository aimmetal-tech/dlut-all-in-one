import { cachedRead } from "./cache.ts";
import { affairs, CampusError, type SchoolConnection } from "./connection.ts";
import { originalUrl } from "./webvpn.ts";

export type AffairsApp = {
  id: string;
  name: string;
  icon: string;
  url: string | null;
  hot: number;
  favorite: boolean;
  window: { start: string; end: string } | null;
};
export type AffairsApps = { groups: { id: string; name: string; apps: AffairsApp[] }[] };

type App = {
  pkid: string; name: string; qxdm: string | null; hot: number; yylj: string;
  tbdm: string | null; tbwjid: string | null;
  timeLimit: boolean; xskssj: string | null; xsjssj: string | null;
};
type Directory = {
  appList: { pkid: string; name: string; value: string; list: App[] }[];
  collectedAppList: { YYID: string }[] | null;
};

const appOrigins = new Set([affairs, "http://syyr.dlut.edu.cn", "https://a.yiban.cn", "https://ehall.dlut.edu.cn"]);

// 与原站一致，单独上传的图标优先于分类内置图标。
function applicationIcon(group: string, app: App) {
  if (app.tbwjid) return `${affairs}/zuul/docrepo/download/file?attachmentId=${encodeURIComponent(app.tbwjid)}`;
  if (!group || !app.tbdm || !/^[\w-]+$/.test(group) || !/^[\w-]+$/.test(app.tbdm)) {
    return "/affairs-icons/default.png";
  }
  return `/affairs-icons/${group}/${app.tbdm}.png`;
}

function applicationUrl(input: string) {
  const raw = URL.parse(input);
  const url = raw && originalUrl(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      !appOrigins.has(url.origin) || url.username || url.password) return null;
  return url.href;
}

function openingHours(app: App) {
  if (!app.timeLimit) return null;
  if (!app.xskssj || !app.xsjssj) throw new CampusError("学工应用缺少开放时段。");
  const start = app.xskssj.replace(" ", "T") + "+08:00";
  const end = app.xsjssj.replace(" ", "T") + "+08:00";
  if (!(Date.parse(start) <= Date.parse(end))) throw new CampusError("学工应用开放时段异常。");
  return { start, end };
}

function parseApps(directory: Directory, authorization: object): AffairsApps {
  if (!Array.isArray(directory?.appList) ||
      (directory.collectedAppList != null && !Array.isArray(directory.collectedAppList))) {
    throw new CampusError("智慧学工没有返回有效的应用目录。");
  }
  // collected 是全校收藏次数，本人收藏以 collectedAppList 为准。
  const favorites = new Set(directory.collectedAppList?.map(item => item.YYID));
  const groups = directory.appList.map(group => {
    if (!group.pkid || !group.name || !Array.isArray(group.list)) throw new CampusError("学工应用分类异常。");
    const apps = group.list.filter(app => !app.qxdm || Object.hasOwn(authorization, app.qxdm)).map(app => {
      if (typeof app.pkid !== "string" || !app.pkid || typeof app.name !== "string" ||
          !Number.isInteger(app.hot) || typeof app.timeLimit !== "boolean") {
        throw new CampusError("学工应用信息异常。");
      }
      return {
        id: app.pkid, name: app.name, icon: applicationIcon(group.value, app), url: applicationUrl(app.yylj), hot: app.hot,
        favorite: favorites.has(app.pkid), window: openingHours(app),
      };
    });
    return { id: group.pkid, name: group.name, apps };
  });
  return { groups };
}

const readDirectory = cachedRead(2 * 60_000, 1, async (client, path) => {
  const { response } = await client.get(path, true);
  const roles = await response.json();
  if ([401, 403].includes(roles?.code)) throw new CampusError("智慧学工会话失效，请重新加载。", 401);
  if (roles?.code !== 200 || !Array.isArray(roles.data)) throw new CampusError("无法读取智慧学工角色。");
  const student = roles.data.find((role: { LABEL: string }) => role.LABEL === "学生");
  if (typeof student?.VALUE !== "string" || !student.VALUE) throw new CampusError("当前账号没有智慧学工学生角色。", 403);
  const user = await client.postAffairs({ role: student.VALUE });
  if (typeof user?.userId !== "string" || !user.userId || !user.authorization || typeof user.authorization !== "object") {
    throw new CampusError("无法获取学生应用权限，请重新登录。", 401);
  }
  const directory = await client.postAffairs({
    path: "appManagement/getAllAppInfo", body: { userId: user.userId, roleCode: "stu", czd: "pc" },
  });
  return { userId: user.userId, catalog: parseApps(directory, user.authorization) };
});

const rolesPath = "/api/zhxg-fwgl/openapi/roles";

export async function getAffairsApps(client: SchoolConnection, refresh = false) {
  return (await readDirectory(client, rolesPath, refresh)).catalog;
}

const readIcon = cachedRead(30 * 60_000, 24, async (client, path) => {
  const { response } = await client.get(path);
  // 原站以 application/octet-stream 返回上传图片。
  const bytes = new Uint8Array(await response.arrayBuffer());
  const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!png && !jpeg) throw new CampusError("学工应用图标格式异常。");
  return { bytes, type: png ? "image/png" : "image/jpeg" };
});

export async function getAffairsIcon(client: SchoolConnection, id: string | null) {
  const { groups } = await getAffairsApps(client);
  const app = groups.flatMap(group => group.apps).find(item => item.id === id);
  if (!app?.icon.startsWith(affairs + "/zuul/docrepo/download/file?")) {
    throw new CampusError("未找到应用图标。", 404);
  }
  return readIcon(client, app.icon);
}

export async function setAffairsFavorite(client: SchoolConnection, input: unknown, checkSession?: () => Promise<void>) {
  if (!input || typeof input !== "object" || !("id" in input) || typeof input.id !== "string" ||
      !input.id || !("favorite" in input) || typeof input.favorite !== "boolean") {
    throw new CampusError("请指定应用和收藏状态。", 400);
  }
  const { id, favorite } = input;
  const find = (data: AffairsApps) => data.groups.flatMap(group => group.apps).find(app => app.id === id);
  const { userId, catalog } = await readDirectory(client, rolesPath, true);
  const app = find(catalog);
  if (!app) throw new CampusError("当前应用不可用，请刷新应用。", 400);
  if (app.favorite === favorite) return catalog;

  await checkSession?.();
  await client.postAffairs({
    path: favorite ? "CollectAppManagement/insert" : "CollectAppManagement/delete",
    body: { yhid: userId, yyid: id },
  });
  const updated = await getAffairsApps(client, true);
  if (find(updated)?.favorite !== favorite) throw new CampusError("未能确认收藏结果，请刷新应用。");
  return updated;
}
