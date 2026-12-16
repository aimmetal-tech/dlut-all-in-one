import { database } from "@/lib/database";

export async function GET() {
  const headers={"Cache-Control":"no-store"};
  try {
    if((await database().get("SELECT 1 FROM schema_migrations WHERE version=2 AND to_regtype('vector') IS NOT NULL"))) {
      return Response.json({ok:true},{headers});
    }
  } catch {
    return Response.json({ok:false},{status:503,headers});
  }
  return Response.json({ok:false},{status:503,headers});
}
