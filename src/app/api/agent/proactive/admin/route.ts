import { siteAccess } from "@/lib/site/http";
import { pushStore } from "@/lib/agent/proactive/store";
import { diagnostics } from "@/lib/agent/proactive/inbox";

export function GET(req:Request) {
  const access=siteAccess(req);
  if (access instanceof Response) return access;
  if (!access.user.admin) return Response.json({error:"仅管理员可查看。"},{status:403});
  return Response.json({history:diagnostics(pushStore())},{headers:{"Cache-Control":"private, no-store"}});
}
