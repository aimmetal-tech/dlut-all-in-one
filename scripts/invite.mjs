import { SiteError, siteStore } from "../backend/runtime/lib/site/store.ts";

const store = siteStore();
try {
  const code = await store.issue(null);
  console.log("管理员邀请码（仅一次，7 天内有效，旧的首码已作废）");
  console.log(code);
} catch (error) {
  if (!(error instanceof SiteError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store.db.close();
}
