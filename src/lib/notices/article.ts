import { load } from "cheerio";
import { recognizeCaptcha } from "./captcha.ts";
import { isSoftware, sources, type noticeRef } from "./feed.ts";

type Reference = NonNullable<ReturnType<typeof noticeRef>>;
type Attachment = { id: string; name: string; url: string };
export type NoticeNode = string | {
  tag: string;
  children: NoticeNode[];
  href?: string;
  src?: string;
  alt?: string;
  colSpan?: number;
  rowSpan?: number;
  align?: "left" | "center" | "right";
};
export type NoticeArticle = Reference & {
  title: string;
  date: string;
  body: NoticeNode[];
  attachments: Attachment[];
  stale?: boolean;
};

const tags = new Set("p div br strong em u s sub sup a img h2 h3 h4 h5 h6 ul ol li table thead tbody tfoot tr td th caption blockquote hr pre".split(" "));

function httpUrl(value: string | undefined, base: string) {
  const url = value && URL.parse(value, base);
  if (!url || url.username || url.password || !["http:", "https:"].includes(url.protocol)) return null;
  return url;
}

export function parseArticle(html: string, ref: Reference): NoticeArticle {
  const $ = load(html);
  const software = isSoftware(ref.source);
  const { origin } = sources[ref.source];
  const title = $(software ? "form .header h2" : ".c_text_34").first().text().replace(/\s+/g, " ").trim();
  const date = $(software ? "form .header > div" : ".c_text_35").first().text().match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const content = $("#vsb_content, .v_news_content").first();
  if (!title || !date || !content.length) throw new Error("未识别通知正文");

  const files = new Map<string, Attachment>();
  $("a[href*='download.jsp']").each((_, el) => {
    const url = httpUrl($(el).attr("href"), ref.url);
    if (url?.origin !== origin || url.pathname !== "/system/_content/download.jsp") return;
    const id = url.searchParams.get("wbfileid");
    const name = $(el).text().replace(/[\x00-\x1f\x7f/\\]/g, " ").trim();
    if (!name || !id || !/^[a-zA-Z0-9_-]+$/.test(id) || url.searchParams.get("urltype") !== "news.DownloadAttachUrl") return;
    files.set(id, { id, name, url: url.href });
  });

  // 学校发布的正文包含 Word 样式和脚本，只重建阅读需要的节点及属性。
  content.find("script,style,noscript,iframe,object,embed,svg,form,template").remove();
  type Node = ReturnType<typeof content.contents>[number];
  function convert(node: Node): NoticeNode[] {
    if (node.type === "text") {
      if (node.parent?.type === "tag" && /^(table|thead|tbody|tfoot|tr)$/.test(node.parent.name)) return [];
      return node.data.trim() || node.data === " " ? [node.data] : [];
    }
    if (node.type !== "tag") return [];
    const children = node.children.flatMap(convert);
    const tag = node.name === "b" ? "strong" : node.name === "i" ? "em" : node.name;
    if (!tags.has(tag)) return children;
    const a = node.attribs;
    if (tag === "img") {
      const image = httpUrl(a.src, ref.url);
      return image?.origin === origin ? [{ tag, src: image.href, alt: a.alt || "通知配图", children: [] }] : [];
    }
    if (tag === "a") {
      const link = httpUrl(a.href, ref.url);
      if (!link) return children;
      return [{ tag, href: link.href, children }];
    }
    if ((tag === "p" || tag === "div") && children.every(child => typeof child !== "string" && child.tag === "br")) return [];
    const item: NoticeNode = { tag, children };
    if (tag === "td" || tag === "th") {
      if (/^\d{1,3}$/.test(a.colspan)) item.colSpan = Number(a.colspan);
      if (/^\d{1,3}$/.test(a.rowspan)) item.rowSpan = Number(a.rowspan);
    }
    const align = a.align || a.style?.match(/text-align:\s*(center|right|left)/i)?.[1];
    if (align === "left" || align === "center" || align === "right") item.align = align;
    return [item];
  }
  const body = content.contents().toArray().flatMap(convert);
  if (!body.length && !files.size) throw new Error("通知正文为空");
  return { ...ref, title, date, body, attachments: [...files.values()] };
}

export function createArticleReader(request: typeof fetch) {
  const cache = new Map<string, { time: number; article: NoticeArticle }>();
  const pending = new Map<string, Promise<NoticeArticle>>();
  async function read(ref: Reference) {
    const response = await request(ref.url, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("原站未返回通知");
    const article = parseArticle(await response.text(), ref);
    if (cache.size >= 64 && !cache.has(ref.url)) cache.delete(cache.keys().next().value!);
    cache.set(ref.url, { time: Date.now(), article });
    return article;
  }
  return function get(ref: Reference) {
    const previous = cache.get(ref.url);
    if (previous && Date.now() - previous.time < 300_000) return Promise.resolve(previous.article);
    const active = pending.get(ref.url);
    if (active) return active;
    const task = read(ref).catch(error => {
      if (previous) return { ...previous.article, stale: true };
      throw error;
    }).finally(() => pending.delete(ref.url));
    pending.set(ref.url, task);
    return task;
  };
}

// 预览、详情和下载校验共享同一份文章，归档仅复用本篇的已核验附件。
const local = globalThis as typeof globalThis & { dlutArticles?: ReturnType<typeof createArticleReader> };
export const getArticle = local.dlutArticles ??= createArticleReader(fetch);

export async function downloadAttachment(article: NoticeArticle, id: string, request = fetch) {
  const file = article.attachments.find(item => item.id === id);
  if (!file) return new Response("通知中没有此附件。", { status: 404 });
  const result=await fetchAttachment(file,article.url,request);
  if(result.status===303) return result;
  return attachmentResponse(file.name,result.body!);
}

export async function fetchAttachment(file:Attachment,referer:string,request=fetch) {
  const result = await request(file.url, {
    headers: { Referer: referer }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
  });
  if (!result.ok || !result.body) {
    await result.body?.cancel();
    throw new Error("附件不可用");
  }
  if (/text\/html/i.test(result.headers.get("content-type") ?? "")) {
    if (!isCaptchaPage(await result.text())) throw new Error("附件不可用");
    const cookies = new Map<string, string>();
    collectCookies(result, cookies);
    try {
      return await solveCaptcha(file, referer, request, cookies);
    } catch {
      // 图片或模型暂不可用时保留原站入口，首页和归档任务仍可人工验证后继续。
      return manualVerification(file);
    }
  }
  return result;
}

const CAPTCHA_PATH = "/system/resource/js/filedownload/createimage.jsp";
const CAPTCHA_ATTEMPTS = 4;
const MAX_CAPTCHA_BYTES = 64 * 1024;

function isCaptchaPage(html: string) {
  const $ = load(html);
  return $("title").text().trim() === "附件下载" && $('input[name="codeValue"]').length > 0;
}

function collectCookies(response: Response, cookies: Map<string, string>) {
  const values = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter((value): value is string => Boolean(value));
  for (const header of values) {
    const pair = header.split(";", 1)[0]?.trim();
    const separator = pair?.indexOf("=") ?? -1;
    if (!pair || separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n]/.test(value)) continue;
    cookies.set(name, value);
  }
}

function cookieHeader(cookies: Map<string, string>) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function manualVerification(file: Attachment) {
  return new Response(null, { status: 303, headers: {
    Location: file.url, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
  } });
}

async function solveCaptcha(file: Attachment, referer: string, request: typeof fetch, cookies: Map<string, string>) {
  for (let attempt = 0; attempt < CAPTCHA_ATTEMPTS; attempt++) {
    const imageUrl = new URL(CAPTCHA_PATH, file.url);
    imageUrl.searchParams.set("randnum", String(Date.now() + attempt));
    const imageHeaders = new Headers({ Referer: referer, Accept: "image/jpeg,image/png,image/*;q=0.8" });
    const currentCookie = cookieHeader(cookies);
    if (currentCookie) imageHeaders.set("Cookie", currentCookie);
    const imageResponse = await request(imageUrl.href, {
      headers: imageHeaders, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    collectCookies(imageResponse, cookies);
    if (!imageResponse.ok || !imageResponse.body || Number(imageResponse.headers.get("content-length")) > MAX_CAPTCHA_BYTES ||
        !/^image\/(?:jpeg|png)\b/i.test(imageResponse.headers.get("content-type") ?? "")) {
      await imageResponse.body?.cancel();
      throw new Error("验证码不可用");
    }
    const image = new Uint8Array(await imageResponse.arrayBuffer());
    if (!image.byteLength || image.byteLength > MAX_CAPTCHA_BYTES) throw new Error("验证码不可用");

    const submitUrl = new URL(file.url);
    submitUrl.searchParams.set("codeValue", await recognizeCaptcha(image));
    const submitHeaders = new Headers({ Referer: referer });
    const submitCookie = cookieHeader(cookies);
    if (submitCookie) submitHeaders.set("Cookie", submitCookie);
    const submitted = await request(submitUrl.href, {
      headers: submitHeaders, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
    });
    collectCookies(submitted, cookies);
    if (!submitted.ok || !submitted.body) {
      await submitted.body?.cancel();
      throw new Error("附件不可用");
    }
    if (!/text\/html/i.test(submitted.headers.get("content-type") ?? "")) return submitted;
    if (!isCaptchaPage(await submitted.text())) throw new Error("附件不可用");
    // 验证码错误时校方复用当前会话并刷新题目；继续取新图重试，不把 HTML 当文件返回。
  }
  return manualVerification(file);
}

export function attachmentResponse(name:string,body:ReadableStream<Uint8Array>) {
  const filename = encodeURIComponent(name).replace(/'/g, "%27");
  return new Response(body, { headers: {
    "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  } });
}
