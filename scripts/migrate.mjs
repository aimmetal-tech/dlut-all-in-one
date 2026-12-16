import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Database } from "../backend/runtime/lib/database.ts";

export async function migrate(db) {
  await db.transaction(async () => {
    await db.run("SELECT pg_advisory_xact_lock(12092158)");
    await db.run("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public");
    await db.run("CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY, applied timestamptz DEFAULT now())");
    for (const version of [1,2,3,4,5]) {
      if (await db.get("SELECT version FROM schema_migrations WHERE version=$1",version)) continue;
      await db.run(await readFile(new URL("../backend/migrations/legacy/"+version+".sql", import.meta.url),"utf8"));
      await db.run("INSERT INTO schema_migrations(version) VALUES($1)",version);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new Database();
  try { await migrate(db); } finally { await db.close(); }
}
