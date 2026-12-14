import { readSchool } from "../auth/account.ts";
import { siteFetch } from "../site/navigation.ts";
import type { AffairsApp, AffairsApps } from "./affairs-apps.ts";

export async function loadCampus<T>(
  url: string, refresh: boolean, signal: AbortSignal, request = siteFetch,
): Promise<{ data: T } | { error: string; status: number }> {
  const res = await readSchool(request, `/api/campus${url}`, signal,
    refresh ? { "X-Campus-Refresh": "1" } : undefined);
  const payload = await res.json();
  return res.ok ? { data: payload } : { error: payload.error, status: res.status };
}

export async function toggleFavorite(
  { id, favorite }: AffairsApp, request = siteFetch,
): Promise<AffairsApps | { error: string }> {
  const response = await request("/api/campus/affairs-apps", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, favorite: !favorite }),
  });
  const result = await response.json();
  return response.ok ? result : { error: result.error };
}

export async function loadNetwork(signal: AbortSignal): Promise<{ webvpn: boolean } | null> {
  const response = await siteFetch("/api/network", { signal, cache: "no-store" });
  return response.ok ? response.json() : null;
}
