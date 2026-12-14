import { readSchool } from "../auth/account.ts";
import { siteFetch } from "../site/navigation.ts";
import type { DoorDevice } from "./types.ts";

type DeviceRow = DoorDevice & { result?: { message: string; failed: boolean } };
export type ListState = { devices: DeviceRow[] } | { error: string; signIn: boolean };

export async function loadDoors(signal: AbortSignal, request = siteFetch): Promise<ListState> {
  const response = await readSchool(request, "/api/doors", signal);
  const data = await response.json();
  return response.ok ? { devices: data.devices } : { error: data.error, signIn: response.status === 401 };
}

export async function submitDoor(
  devices: DeviceRow[], { id, pinned }: DoorDevice, action: "open" | "pin", request = siteFetch,
): Promise<ListState> {
  const opening = action === "open";
  const withResult = (message: string, failed: boolean) => ({
    devices: devices.map(row => row.id === id ? { ...row, result: { message, failed } } : row),
  });
  try {
    const response = await request("/api/doors", {
      method: opening ? "POST" : "PATCH",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opening ? { id, confirm: true } : { id, pinned: !pinned }),
    });
    const data = await response.json();
    if (response.status === 401) return { error: data.error, signIn: true };
    if (response.ok && !opening) return { devices: data.devices };
    return withResult(response.ok ? data.message : data.error, !response.ok);
  } catch {
    return withResult(opening ? "开门结果未知，请先核实现场情况。" : "置顶状态未知，请刷新设备。", true);
  }
}
