import { decode } from "../../api/response.ts";
import { readSchool } from "../auth/account.ts";
import { siteFetch } from "../site/navigation.ts";
import type { AffairsApp, AffairsApps } from "./affairs-apps.ts";

export async function loadCampus<T>(
  url: string, refresh: boolean, signal: AbortSignal, request = siteFetch,
): Promise<{ data: T } | { error: string; status: number; errcode:number }> {
  const res = await readSchool<T>(request, `/api/v1/campus${url}`, signal,
    refresh ? { "X-Campus-Refresh": "1" } : undefined);
  return res.ok ? { data: res.data } : { error: res.errmsg, status: res.status, errcode:res.errcode };
}

export async function toggleFavorite(
  { id, favorite }: AffairsApp, request = siteFetch,
): Promise<AffairsApps | { error: string }> {
  const response = await request("/api/v1/campus/affairs-apps/"+encodeURIComponent(id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite: !favorite }),
  });
  const result = await decode<AffairsApps>(response);
  return result.ok ? result.data : { error: result.errmsg };
}

export async function loadNetwork(signal: AbortSignal): Promise<{ webvpn: boolean } | null> {
  const response = await siteFetch("/api/v1/campus/network", { signal, cache: "no-store" });
  const result=await decode<{webvpn:boolean}>(response);
  return result.ok ? result.data : null;
}
