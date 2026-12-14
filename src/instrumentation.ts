export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { removeLegacyCredentials } = await import("./lib/auth/school");
  await removeLegacyCredentials();
  if (process.env.LLM_API_KEY && process.env.LLM_BASE_URL) {
    const { startNoticeSync } = await import("./lib/notices/sync");
    startNoticeSync();
  }
}
