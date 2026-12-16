import { authRequired, decode } from "../../api/response.ts";
import { readSchool } from "../auth/account.ts";
import { siteFetch } from "../site/navigation.ts";
import type { DoorDevice } from "./types.ts";

type DeviceRow = DoorDevice & { result?: { message: string; failed: boolean } };
export type ListState = { devices: DeviceRow[] } | { error: string; signIn: boolean };

export async function loadDoors(signal: AbortSignal, request = siteFetch): Promise<ListState> {
  const result = await readSchool<{devices:DoorDevice[]}>(request, "/api/v1/doors/devices", signal);
  return result.ok ? {devices:result.data.devices} : {error:result.errmsg,signIn:authRequired(result.errcode)};
}

export async function submitDoor(
  devices: DeviceRow[], { id, pinned }: DoorDevice, action: "open" | "pin", request = siteFetch,
): Promise<ListState> {
  const opening = action === "open";
  const withResult = (message: string, failed: boolean) => ({
    devices: devices.map(row => row.id === id ? { ...row, result: { message, failed } } : row),
  });
  try {
    const response = await request("/api/v1/doors/devices/"+encodeURIComponent(id)+(opening?"/open":""), {
      method: opening ? "POST" : "PATCH",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opening ? { confirm: true } : { pinned: !pinned }),
    });
    const result=await decode<{message:string;devices:DoorDevice[]}>(response);
    if (authRequired(result.errcode)) return { error: result.errmsg, signIn: true };
    if (result.ok && !opening) return { devices: result.data.devices };
    return withResult(result.ok ? result.data.message : result.errmsg, !result.ok);
  } catch {
    return withResult(opening ? "开门结果未知，请先核实现场情况。" : "置顶状态未知，请刷新设备。", true);
  }
}
