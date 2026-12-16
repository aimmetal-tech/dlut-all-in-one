import { request } from "node:http";
import { headers } from "next/headers";
import { cache } from "react";
import { parseEnvelope } from "./response";
import { Code } from "./codes";
import type { components } from "./schema";

export type SiteUser = components["schemas"]["User"];

export function localHost(headers: Headers) {
  const host = headers.get("host");
  return host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? host : null;
}

export async function serverRead<T>(path: string, source: Headers) {
  const host = localHost(source);
  if (!host) throw new Error("请求地址无效。");
  const prefix = "dlut-site-" + (host.split(":")[1] || "80") + "=";
  const cookie = source.get("cookie")?.split(";").map(s=>s.trim()).find(s=>s.startsWith(prefix));
  if (!cookie) return null;
  // Always connect to the configured backend. Forward just this site's cookie and validated authority.
  const endpoint = new URL("/api/v1/" + path, process.env.DLUT_API_ORIGIN || "http://127.0.0.1:8000");
  return new Promise<T|null>((resolve,reject)=>{
    const req = request(endpoint, {headers:{host,cookie,origin:"http://"+host}}, response=>{
      const parts:Buffer[]=[];
      response.on("data",chunk=>parts.push(chunk));
      response.on("error",reject);
      response.on("end",()=>{
        try {
          const result=parseEnvelope<T>(JSON.parse(Buffer.concat(parts).toString()));
          if (result.errcode===Code.SITE_EXPIRED) return resolve(null);
          if (response.statusCode!==200 || result.errcode!==Code.SUCCESS) throw new Error("读取失败。");
          resolve(result.data);
        } catch { reject(new Error("后端服务暂不可用。")); }
      });
    });
    req.setTimeout(path==="site/session"?5000:25000,()=>req.destroy(new Error("后端响应超时。")));
    req.on("error",reject);
    req.end();
  });
}

export const serverData = cache(async <T>(path: string) => serverRead<T>(path,await headers()));
