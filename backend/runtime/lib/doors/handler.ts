import { randomUUID } from "node:crypto";
import type { CookieJar } from "tough-cookie";
import { permitted } from "../auth/http.ts";
import { isWhistleExpired, whistleExpired } from "../auth/errors.ts";
import { accountVersion } from "../auth/session.ts";
import { CampusError } from "../campus/connection.ts";
import type { AccessRow, DoorAction, withDoorPanel } from "./platform.ts";
import type { DoorDevice } from "./types.ts";

const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });

type State = {
  expires: number;
  references: Map<string, AccessRow>;
  reading?: Promise<DoorDevice[]>;
  busy: boolean;
};

function publish(state: State, rows: AccessRow[]): DoorDevice[] {
  state.references.clear();
  state.expires = Date.now() + 5 * 60_000;
  return rows.map(row => {
    const id = randomUUID();
    state.references.set(id, { ...row });
    const { name, online, pinned, canPin, canOpen } = row;
    return { id, name, online, pinned, canPin, canOpen };
  });
}

function parseAction(method: string, body: unknown): { id: string; action: DoorAction } {
  if (body && typeof body === "object" && "id" in body && typeof body.id === "string" &&
      Object.keys(body).length === 2) {
    if (method === "POST" && "confirm" in body && body.confirm === true) {
      return { id: body.id, action: { type: "open" } };
    }
    if (method === "PATCH" && "pinned" in body && typeof body.pinned === "boolean") {
      return { id: body.id, action: { type: "pin", pinned: body.pinned } };
    }
  }
  throw new CampusError("请选择有效的门禁操作并确认。", 400);
}

export function createDoorHandler(getSession: (active?: () => boolean | Promise<boolean>) => Promise<CookieJar | null>, visit: typeof withDoorPanel) {
  const states = new WeakMap<CookieJar, State>();
  return async function handle(req: Request, active: () => boolean | Promise<boolean> = () => true) {
    if (!permitted(req)) return error("仅允许从本机工具箱访问。", 403);
    if (req.method !== "GET" && req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return error("请求格式错误。", 415);
    }
    try {
      const session = await getSession(req.method === "GET" ? active : undefined);
      if (!session || !await active()) return error("请先使用大工统一身份认证登录。", 401);
      const state: State = states.get(session) ?? { expires: 0, references: new Map(), busy: false };
      states.set(session, state);
      async function checkSession() {
        if (await getSession() !== session || !await active() || req.signal.aborted) {
          throw new CampusError("本次登录已结束，请重新加载。", 401);
        }
      }
      if (req.method === "GET") {
        if (state.busy) return error("正在处理门禁操作，请稍后刷新。", 409);
        state.reading ??= visit(session, async panel => publish(state, panel.devices))
          .finally(() => { state.reading = undefined; });
        const devices = await state.reading.catch(cause => {
          if (!(cause instanceof CampusError) || cause.status !== 401) throw cause;
          const response = error(cause.message, cause.status);
          response.headers.set("X-School-Recover", accountVersion(session));
          return response;
        });
        await checkSession();
        if (devices instanceof Response) return devices;
        return Response.json({ devices }, { headers });
      }

      const { id, action } = parseAction(req.method, await req.json().catch(() => null));
      if (state.busy || state.reading) return error("正在处理门禁请求，请勿重复操作。", 409);
      const selected = state.references.get(id);
      if (!selected || Date.now() >= state.expires) {
        const response=error("设备列表已过期，请刷新设备。",409);
        response.headers.set("X-Door-State","expired");
        return response;
      }
      if (action.type === "open" ? !selected.canOpen || !selected.online : !selected.canPin) {
        return error("该设备当前不可操作，请刷新设备。", 409);
      }
      // 在等待校方响应前消费一次性引用，防止双击或网络重放造成重复操作。
      state.references.delete(id);
      state.busy = true;
      try {
        await checkSession();
        return await visit(session, async panel => {
          const matches = panel.devices.filter(d => d.code === selected.code);
          const device = matches[0];
          if (matches.length !== 1 || device.name !== selected.name) {
            throw new CampusError("可通行设备已变化，请刷新设备。", 409);
          }
          const guard = async () => {
            await checkSession();
            if (Date.now() >= state.expires) throw new CampusError("设备列表已过期，请刷新设备。", 409);
          };
          if (action.type === "open") {
            if (!device.online || !device.canOpen) throw new CampusError("设备离线或不再允许开门。", 409);
            await panel.perform(device, action, guard);
            return Response.json({ message: "门禁平台已受理，请确认现场门状态。" }, { headers });
          }
          if (!device.canPin) throw new CampusError("该设备不支持置顶。", 409);
          let latest = panel.devices;
          if (device.pinned !== action.pinned) {
            await panel.perform(device, action, guard);
            latest = await panel.refresh();
          }
          await checkSession();
          const updated = latest.filter(item => item.code === device.code);
          if (updated.length !== 1 || updated[0].name !== selected.name || updated[0].pinned !== action.pinned) {
            throw new CampusError("置顶状态尚未同步，请刷新设备核对。", 409);
          }
          return Response.json({ devices: publish(state, latest) }, { headers });
        });
      } finally {
        state.busy = false;
      }
    } catch (cause) {
      if (isWhistleExpired(cause)) return error(whistleExpired.error, 401);
      if (cause instanceof CampusError) return error(cause.message, cause.status);
      // 上游异常可能带有凭据，不将原始错误返回给客户端。
      if (req.method === "POST") return error("无法确认开门结果，请核对现场状态，未自动重试。", 502);
      return error("无法读取门禁平台，请检查网络连接并刷新。", 502);
    }
  };
}
