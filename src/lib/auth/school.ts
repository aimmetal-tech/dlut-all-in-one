import { readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../site/paths.ts";
import { createAuthHandler } from "./http.ts";
import { LocalSession } from "./session.ts";
import { pushStore } from "../agent/proactive/store.ts";

// 升级时一并清理未再登录的账号。只删除旧版凭据及写入中断留下的临时文件。
export async function removeLegacyCredentials(directory = dataDir) {
  const users = join(directory, "users");
  const entries = await readdir(users, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(entry.name)) continue;
    const path = join(users, entry.name);
    for (const name of await readdir(path)) {
      if (/^credentials\.enc(?:\.\d+\.tmp)?$/.test(name)) await rm(join(path, name), { force: true });
    }
  }
}

export function createSchoolAccounts(directory: string, request: typeof fetch) {
  const accounts = new Map<string, { session: LocalSession; auth: ReturnType<typeof createAuthHandler> }>();
  return function schoolAccount(userId: string) {
    const existing = accounts.get(userId);
    if (existing) return existing;
    // 仅使用服务端生成的工具箱用户 ID。旧版单人 session.json 无法确认归属，不自动导入。
    const session = new LocalSession(join(directory, "users", userId, "session.json"), request, () => {
      if (directory === dataDir && existsSync(join(directory, "proactive.sqlite"))) pushStore().clearSchool(userId);
    });
    const account = { session, auth: createAuthHandler(session) };
    accounts.set(userId, account);
    return account;
  };
}

const server = globalThis as typeof globalThis & { dlutSchoolAccounts?: ReturnType<typeof createSchoolAccounts> };
export const schoolAccount = server.dlutSchoolAccounts ??= createSchoolAccounts(dataDir, fetch);
