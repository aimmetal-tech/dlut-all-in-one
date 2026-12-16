import type { CookieJar } from "tough-cookie";
import { affairs, affairsLogin, SchoolConnection, teaching, teachingLogin } from "./connection.ts";
import { isOffCampus } from "./network.ts";

// 校园页面和助手可能由不同的路由模块加载，按同一次学校登录复用业务连接。
type Connections = Map<string, SchoolConnection>;
const local = globalThis as typeof globalThis & { dlutCampus?: WeakMap<CookieJar, Connections> };
const sessions = local.dlutCampus ??= new WeakMap<CookieJar, Connections>();

export function campusAccess(jar: CookieJar, origin = teaching) {
  const connections = sessions.get(jar) ?? new Map<string, SchoolConnection>();
  sessions.set(jar, connections);
  return {
    current: () => connections.get(origin),
    async connect() {
      const webvpn = await isOffCampus();
      const existing = connections.get(origin);
      if (existing?.webvpn === webvpn) return existing;
      const school = new SchoolConnection(jar, origin, origin === affairs ? affairsLogin : teachingLogin, fetch, webvpn);
      connections.set(origin, school);
      return school;
    },
    invalidate(school: SchoolConnection) {
      if (connections.get(origin) === school) connections.delete(origin);
    },
  };
}
