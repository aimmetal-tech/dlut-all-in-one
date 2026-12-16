import { Code } from "./codes.ts";
import type { components } from "./schema";

export type Envelope<T> = Omit<components["schemas"]["ApiResponse_Any_"], "data"> & { data:T };
export type Result<T> = Envelope<T> & { ok:boolean; status:number; headers:Headers };

export function parseEnvelope<T>(value: unknown): Envelope<T> {
  const result = value as Partial<Envelope<T>> | null;
  if (!result || typeof result !== "object" || !Number.isInteger(result.errcode) ||
      typeof result.errmsg !== "string" || !("data" in result)) throw new Error("服务响应格式异常。");
  if (result.errcode === Code.SITE_EXPIRED && typeof window !== "undefined" && location.pathname !== "/sign-in") {
    window.location.replace("/sign-in?next=" + encodeURIComponent(location.pathname + location.search));
  }
  return result as Envelope<T>;
}

export async function decode<T>(response: Response): Promise<Result<T>> {
  const body = parseEnvelope<T>(await response.json());
  return { ...body, ok: response.ok && body.errcode === Code.SUCCESS,
    status: response.status, headers: response.headers };
}

export function authRequired(code: number) {
  return code === Code.SCHOOL_REQUIRED || code === Code.SCHOOL_EXPIRED || code === Code.SCHOOL_RECOVER;
}

export function json(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
  return { method, signal, cache: "no-store", ...(body === undefined ? {} :
    { headers: { "Content-Type":"application/json" }, body: JSON.stringify(body) }) };
}
