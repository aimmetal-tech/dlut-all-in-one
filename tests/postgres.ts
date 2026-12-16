import type { TestContext } from "node:test";
import { Database } from "../backend/runtime/lib/database.ts";
import { migrate } from "../scripts/migrate.mjs";

export async function testDatabase(t:TestContext) {
  const url=process.env.TEST_DATABASE_URL;
  if(!url) throw Error("请通过 pnpm test 运行 PostgreSQL 测试");
  const schema="test_"+crypto.randomUUID().replaceAll("-","");
  const db=new Database(url,schema);
  await db.run("CREATE SCHEMA "+schema);
  const local=globalThis as typeof globalThis & Record<string,unknown>;
  const names=["dlutDatabase","dlutSite","dlutNoticesIndex","dlutConversations","dlutPush"];
  const previous=names.map(n=>local[n]);
  for(const n of names) delete local[n];
  local.dlutDatabase=db;
  t.after(async ()=>{
    names.forEach((n,i)=>{local[n]=previous[i];});
    await db.run("DROP SCHEMA "+schema+" CASCADE");
    await db.close();
  });
  await migrate(db);
  return db;
}
