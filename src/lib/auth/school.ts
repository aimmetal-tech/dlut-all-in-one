import { join } from "node:path";
import { dataDir } from "../site/paths.ts";
import { createAuthHandler } from "./http.ts";
import { LocalSession } from "./session.ts";

export function createSchoolAccounts(directory: string, request: typeof fetch, secret = process.env.CAMPUS_CREDENTIAL_KEY) {
  const accounts = new Map<string, { session: LocalSession; auth: ReturnType<typeof createAuthHandler> }>();
  return function schoolAccount(userId: string) {
    const existing = accounts.get(userId);
    if (existing) return existing;
    // 仅使用服务端生成的工具箱用户 ID。旧版单人 session.json 无法确认归属，不自动导入。
    const session = new LocalSession(join(directory, "users", userId, "session.json"), request, secret);
    const account = { session, auth: createAuthHandler(session) };
    accounts.set(userId, account);
    return account;
  };
}

const server = globalThis as typeof globalThis & { dlutSchoolAccounts?: ReturnType<typeof createSchoolAccounts> };
export const schoolAccount = server.dlutSchoolAccounts ??= createSchoolAccounts(dataDir, fetch);
