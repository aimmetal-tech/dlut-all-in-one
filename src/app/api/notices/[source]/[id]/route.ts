import { archivedFile } from "@/lib/notices/archive";
import { database } from "@/lib/database";
import { downloadAttachment, getArticle } from "@/lib/notices/article";
import { groupCodes } from "@/lib/notices/group-codes";
import { noticeRef } from "@/lib/notices/feed";
import { siteAccess } from "@/lib/site/http";

export async function GET(request: Request, { params }: { params: Promise<{ source: string; id: string }> }) {
  const access = await siteAccess(request);
  if (access instanceof Response) return access;
  const { source, id } = await params;
  const ref = noticeRef(source, id);
  if (!ref) return Response.json({ error: "通知地址无效。" }, { status: 404 });
  const query = new URL(request.url).searchParams;
  const file = query.get("file");
  try {
    const article = await getArticle(ref);
    if (file !== null) return await archivedFile(database(),article,file) ?? await downloadAttachment(article, file);
    return Response.json(query.get("groups") === "1" ? await groupCodes(article) : article,
      { headers: { "Cache-Control": "no-store" } });
  } catch {
    if (file !== null) return new Response("暂时无法下载附件，请返回通知并从学校原文下载。", { status: 502 });
    return Response.json({ error: "暂时无法读取通知正文。" }, { status: 502 });
  }
}
