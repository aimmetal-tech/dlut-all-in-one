import { timingSafeEqual } from "node:crypto";
import { noticeIndex } from "../../notices/index.ts";
import { claim, receipt } from "./delivery.ts";
import { pushStore } from "./store.ts";

const account = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{4,11}$/.test(v);
const messageId = (v: unknown): v is string => typeof v === "string" && /^-?[1-9]\d{0,19}$/.test(v);
const response = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control":"no-store" } });

export function qqConfigured() {
  const token = process.env.DLUT_QQ_TOKEN;
  return !!token && token !== process.env.LLM_API_KEY && token !== process.env.EMBEDDING_API_KEY;
}

export async function handleQQ(req: Request, action: string, db = pushStore, notices = noticeIndex) {
  const expected = Buffer.from("Bearer " + process.env.DLUT_QQ_TOKEN);
  const actual = Buffer.from(req.headers.get("authorization") ?? "");
  if (!qqConfigured() || actual.length !== expected.length || !timingSafeEqual(actual,expected)) return response(null,401);
  const invalid = () => response(null,400);
  if (req.method !== "POST" || req.headers.get("origin") || !req.headers.get("content-type")?.startsWith("application/json")) return invalid();
  const body = await req.json().catch(() => null);
  if (!account(body?.bot)) return invalid();
  const { bot,qq,id,status,message } = body;
  const store = db();
  if (action === "outbox") return response(claim(store,notices(),bot) ?? null);
  if (action === "receipts") {
    if (typeof id !== "string" || !["sent","unknown","failed"].includes(status) ||
        (status === "sent" && !messageId(message))) return invalid();
    receipt(store,bot,id,status,status === "sent" ? message : null);
    return response(null);
  }
  if (!account(qq)) return invalid();
  if (action === "bind" && typeof body.code === "string" && /^DLUT-[A-F0-9]{16}$/.test(body.code)) {
    return response({ ok: store.identify(bot,qq,body.code,Date.now()) });
  }
  return invalid();
}
