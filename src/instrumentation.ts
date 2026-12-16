export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { removeLegacyCredentials } = await import("./lib/auth/school");
  await removeLegacyCredentials();
  if (process.env.DATABASE_URL && process.env.NEXT_PHASE!=="phase-production-build") {
    const { startNoticeSync } = await import("./lib/notices/sync");
    startNoticeSync();
  }
}
