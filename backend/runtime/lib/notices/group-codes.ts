import jsQR from "jsqr";
import sharp from "sharp";
import type { NoticeArticle, NoticeNode } from "./article.ts";
import { sources } from "./feed.ts";

export type GroupCode = { src: string; label: string };

// 只判断邀请链接的类型，不访问或向客户端返回解码内容。
function platform(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port) return;
  const { hostname, pathname, protocol, searchParams } = url;
  if (hostname === "qm.qq.com" && /^https?:$/.test(protocol) &&
    (/^\/q\/[\w-]+$/.test(pathname) || (pathname === "/cgi-bin/qm/qr" && searchParams.get("k")))) return "QQ";
  if (hostname === "applink.feishu.cn" && /^(https|feishu):$/.test(protocol) &&
    pathname === "/client/chat/chatter/add_by_link" && searchParams.get("link_token")) return "飞书";
  if (hostname.endsWith(".feishu.cn") && protocol === "https:" &&
    pathname === "/invite/add-group" && searchParams.get("token")) return "飞书";
}

// 保留图片前后的短标题。报名群号和咨询群二维码可能紧挨着，不能用正文里的群号给图片命名。
function pictures(body: NoticeNode[]) {
  const parts: (string | { src: string; alt?: string })[] = [];
  let line = "";
  function flush() {
    if (line.trim()) parts.push(line.trim().replace(/\s+/g, " "));
    line = "";
  }
  function visit(node: NoticeNode) {
    if (typeof node === "string") {
      line += node;
      return;
    }
    if (node.tag === "img" && node.src) {
      flush();
      parts.push({ src: node.src, alt: node.alt });
      return;
    }
    const block = /^(p|div|br|li|td|th|h[2-6]|caption)$/.test(node.tag);
    if (block) flush();
    node.children.forEach(visit);
    if (block) flush();
  }
  body.forEach(visit);
  flush();

  const images = new Map<string, string>();
  for (const [i, part] of parts.entries()) {
    if (typeof part === "string" || images.has(part.src)) continue;
    const after = parts[i + 1];
    const label = [part.alt, parts[i - 1], typeof after === "string" && !/[：:]$/.test(after) && after]
      .find((text): text is string => typeof text === "string" && /^.{0,36}群聊?(?:的?二维码)?[：:]?$/.test(text)
        && !/微信|扫码|加入|加群|入群|\d{5,}/.test(text));
    images.set(part.src, label?.replace(/[：:]$/, "") ?? "");
  }
  return [...images];
}

const maxBytes = 4 * 1024 * 1024;

async function decode(src: string, request: typeof fetch) {
  const response = await request(src, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes ||
      !/^image\/(png|jpeg|webp|gif)\b/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  const { data, info } = await sharp(Buffer.concat(chunks), { limitInputPixels: 16_000_000 })
    .resize(256, 448, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixels = new Uint8ClampedArray(data);
  const read = () => jsQR(pixels, info.width, info.height, { inversionAttempts: "dontInvert" });
  const original = read();
  if (original) return platform(original.data);
  // 官网彩色 QQ 群码是浅色圆点，按最深色通道二值化后再识别。
  for (let i = 0; i < pixels.length; i += 4) {
    const ink = Math.min(data[i], data[i + 1], data[i + 2]) < 215 ? 0 : 255;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = ink;
  }
  const code = read();
  return code && platform(code.data);
}

async function scan(article: NoticeArticle, request: typeof fetch) {
  const images = pictures(article.body);
  const codes: GroupCode[] = [];
  for (let i = 0; i < images.length; i += 2) {
    const batch = await Promise.all(images.slice(i, i + 2).map(async ([src, caption]) => {
      if (URL.parse(src)?.origin !== sources[article.source].origin) return;
      // 单张配图失效或损坏不影响同一通知的其他群码。
      const kind = await decode(src, request).catch(() => undefined);
      if (!kind) return;
      const label = caption.includes(kind) ? caption : kind + " · " + (caption || "群二维码");
      return { src, label };
    }));
    for (const code of batch) if (code) codes.push(code);
  }
  return codes;
}

// 随正文缓存一起失效，同一篇通知的并发引用只识别一次。
const cache = new WeakMap<NoticeArticle, Promise<GroupCode[]>>();
export function groupCodes(article: NoticeArticle, request = fetch) {
  const pending = cache.get(article);
  if (pending) return pending;
  const result = scan(article, request);
  cache.set(article, result);
  return result;
}
