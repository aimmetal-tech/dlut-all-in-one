import { siteFetch } from "../site/navigation.ts";
import type { NoticeArticle } from "./article.ts";
import type { Feed } from "./feed.ts";
import type { GroupCode } from "./group-codes.ts";

export async function loadArchive(signal: AbortSignal): Promise<Feed[] | null> {
  const response = await siteFetch("/api/notices", { signal });
  return response.ok ? response.json() : null;
}

export async function loadArticle(path: string, signal: AbortSignal): Promise<NoticeArticle | null> {
  const response = await siteFetch("/api" + path, { signal });
  return response.ok ? response.json() : null;
}

export async function loadGroupCodes(path: string, signal: AbortSignal): Promise<GroupCode[]> {
  const response = await siteFetch(`/api${path}?groups=1`, { signal });
  return response.ok ? response.json() : [];
}
