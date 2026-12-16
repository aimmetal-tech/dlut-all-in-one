import { decode } from "../../api/response.ts";
import { siteFetch } from "../site/navigation.ts";
import type { NoticeArticle } from "./article.ts";
import type { Feed } from "./feed.ts";
import type { GroupCode } from "./group-codes.ts";

export async function loadArchive(signal: AbortSignal): Promise<Feed[] | null> {
  const response = await siteFetch("/api/v1/notices/archive", { signal });
  const result=await decode<Feed[]>(response);
  return result.ok ? result.data : null;
}

export async function loadArticle(path: string, signal: AbortSignal): Promise<NoticeArticle | null> {
  const response = await siteFetch("/api/v1" + path, { signal });
  const result=await decode<NoticeArticle>(response);
  return result.ok ? result.data : null;
}

export async function loadGroupCodes(path: string, signal: AbortSignal): Promise<GroupCode[]> {
  const response = await siteFetch(`/api/v1${path}/groups`, { signal });
  const result=await decode<GroupCode[]>(response);
  return result.ok ? result.data : [];
}
