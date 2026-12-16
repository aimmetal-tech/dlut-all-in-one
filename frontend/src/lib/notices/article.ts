import type { components } from "../../api/schema";
import type { Source } from "./feed";
export type NoticeArticle = components["schemas"]["Article"] & { source: Source };
export type NoticeNode = NoticeArticle["body"][number];
