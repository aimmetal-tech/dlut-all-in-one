import { createHash, randomInt } from "node:crypto";
import type { CookieJar } from "tough-cookie";
import { accessEntry, accessOrigin, CampusError, SchoolConnection } from "../campus/connection.ts";
import { isOffCampus } from "../campus/network.ts";
import { webVpnOrigin, webVpnUrl } from "../campus/webvpn.ts";
import type { DoorDevice } from "./types.ts";

export type AccessRow = Omit<DoorDevice, "id"> & { code: string };
export type DoorAction = { type: "pin"; pinned: boolean } | { type: "open" };
export type DoorPanel = {
  devices: AccessRow[];
  perform: (device: AccessRow, action: DoorAction, checkSession: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<AccessRow[]>;
};

const signSalt = "2323dsfadfewrasa3434";
const projectCd = "DA_LIAN_LI_GONG_MENJIN";
const pageSize = 50;
const requestParam = JSON.stringify({
  results: "deviceCode,deviceName,deviceType,installFullAddr,attr.onLine,attr.doorModel,attr.inRair,attr.doorLock",
});
const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function authHeaders() {
  const timestamp = Date.now().toString();
  const nonce = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("");
  const digest = createHash("md5").update(`${timestamp}#${signSalt}#${nonce}`).digest("hex");
  return { "Auth-Timestamp": timestamp, "Auth-Sign": digest + nonce };
}

type RecordRow = {
  deviceName: string;
  deviceCode: string;
  _isTop: boolean | null;
  attr?: { onLine?: string };
};
type ListPage = {
  pageData: RecordRow[];
  pageInfo: { totalRecord: number; currentPage: number };
};

class DoorConnection extends SchoolConnection {
  private personId?: string;

  // WebVPN 代管业务 Cookie。与学校门禁页面一样，只在当前登录期使用本站的业务令牌。
  private async prepareAccessSession() {
    const entry = new URL(accessEntry, accessOrigin);
    const url = new URL("/wengine-vpn/cookie", webVpnOrigin);
    url.search = new URLSearchParams({
      method: "get", host: entry.host, scheme: "http", path: entry.pathname, vpn_timestamp: String(Date.now()),
    }).toString();
    const response = await this.request(url, {
      headers: { Cookie: this.jar.getCookieStringSync(url), Referer: webVpnUrl(entry.href) },
      cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new CampusError("无法读取 WebVPN 门禁登录状态，请刷新设备。", 401);
    const token = (await response.text()).match(/(?:^|;\s*)shfb-token=([^;\s]+)/)?.[1];
    if (!token) throw new CampusError("WebVPN 门禁会话已失效，请刷新设备。", 401);
    this.jar.setCookieSync(`shfb-token=${token}; Path=/`, accessOrigin);
  }

  private async post<T>(path: string, fields: Record<string, string>, failure: string): Promise<T> {
    const token = this.jar.getCookiesSync(accessOrigin + accessEntry).find(c => c.key === "shfb-token")?.value;
    if (!token) throw new CampusError("门禁登录已失效，请重新登录。", 401);
    // 表单只发送一次，不跟随重定向，也不因超时或登录失效重放。
    const response = await this.postForm(path, new URLSearchParams({ ...fields, token }), authHeaders());
    if (response.status === 401 || response.status === 403 || response.status === 302) {
      throw new CampusError("门禁会话已失效，请刷新设备。", 401);
    }
    if (!response.ok) throw new CampusError(failure);
    const result = await response.json();
    if (result?.code === 241000 || result?.code === 131000) {
      throw new CampusError("门禁会话已失效，请刷新设备。", 401);
    }
    if (result?.success !== true) throw new CampusError(failure);
    return result.data;
  }

  private async user() {
    if (this.personId) return this.personId;
    await this.connect();
    if (this.webvpn) await this.prepareAccessSession();
    const info = await this.post<{ userId: string | number }>("/urmp/user/info", {}, "无法读取当前门禁用户。");
    if (!info || !["string", "number"].includes(typeof info.userId) || !String(info.userId).trim()) {
      throw new CampusError("门禁平台未返回有效的用户信息。");
    }
    const id = String(info.userId);
    if (!/^[\w-]+$/.test(id)) throw new CampusError("门禁用户标识格式异常。");
    this.jar.setCookieSync(`SET_UID=${id}; Path=/`, accessOrigin);
    this.personId = id;
    return id;
  }

  async panel(): Promise<DoorPanel> {
    const personId = await this.user();
    const conditions = JSON.stringify({
      deviceCode: "", deviceStatus: "10", sendStatus: "10", mediumType: "", personId,
      orderColumn: "send_status_time", isAsc: false, keyword: "", regionCds: "", deviceType: "",
    });
    const read = async () => {
      const devices: AccessRow[] = [];
      const codes = new Set<string>();
      const names = new Set<string>();
      for (let page = 1; ; page++) {
        const result = await this.post<ListPage>("/cser/medium/device/listWithRoomNew", {
          conditions, currentPage: String(page), isPage: "true", isTop: "true",
          pageSize: String(pageSize), projectCd, requestParam,
        }, "未能读取可通行的设备。");
        const total = result?.pageInfo?.totalRecord;
        if (!Array.isArray(result?.pageData) || !Number.isSafeInteger(total) || total < 0 ||
            result.pageInfo.currentPage !== page || result.pageData.length > pageSize) {
          throw new CampusError("门禁平台未返回有效的设备列表。");
        }
        for (const record of result.pageData) {
          const code = record.deviceCode;
          const name = record.deviceName?.trim();
          if (!name || typeof code !== "string" || !code || codes.has(code) || names.has(name)) {
            throw new CampusError("设备信息缺失或重复，无法安全区分。请刷新设备。", 409);
          }
          codes.add(code);
          names.add(name);
          const online = record.attr?.onLine === "10";
          devices.push({ name, code, online, canOpen: online, canPin: true, pinned: record._isTop === true });
        }
        if (devices.length === total) return devices;
        if (!result.pageData.length || devices.length > total) {
          throw new CampusError("门禁列表在加载时发生变化，请刷新设备。", 409);
        }
      }
    };

    const devices = await read();
    return {
      devices,
      refresh: read,
      perform: async (device, action, check) => {
        if (!devices.includes(device)) throw new CampusError("设备不在当前可通行列表。", 409);
        const deviceCode = device.code;
        await check();
        if (action.type === "pin") {
          await this.post(action.pinned ? "/cser/device/info/top" : "/cser/device/info/cancelTop",
            { deviceCode, name: "listWithRoom", projectCd }, "门禁平台未确认置顶变更，请刷新核对。");
          return;
        }
        await this.post("/cser/device/info/command/sendRoomBatch", {
          commandCode: "OPEN", commandParams: "{}", conditions: JSON.stringify({ personId, delStatus: "0" }),
          deviceCode, isCommon: "yes", pageSize: "-1", projectCd,
        }, "门禁平台未确认开门成功，请核对现场状态。");
      },
    };
  }
}

export function createDoorClient(request: typeof fetch, offCampus = async () => false) {
  const connections = new WeakMap<CookieJar, DoorConnection>();
  return async function withDoorPanel<T>(session: CookieJar, run: (panel: DoorPanel) => Promise<T>) {
    const active = connections.get(session);
    const webvpn = await offCampus();
    const client = active?.webvpn === webvpn ? active : new DoorConnection(session, accessOrigin, accessEntry, request, webvpn);
    connections.set(session, client);
    try {
      return await run(await client.panel());
    } catch (error) {
      if (error instanceof CampusError && error.status === 401 && connections.get(session) === client) {
        connections.delete(session);
      }
      throw error;
    }
  };
}

export const withDoorPanel = createDoorClient(fetch, isOffCampus);
