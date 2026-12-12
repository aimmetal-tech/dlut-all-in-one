import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "./paths.ts";
import { usernamePattern } from "./navigation.ts";

export type SiteUser = { id: string; username: string; admin: boolean };
export const lifetime = 7 * 24 * 60 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

export class SiteError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export class SiteStore {
  private db: DatabaseSync;
  private attempts = new Map<string, { count: number; until: number }>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "accounts.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        salt TEXT NOT NULL, password_hash TEXT NOT NULL, admin INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, hint TEXT NOT NULL,
        issuer TEXT REFERENCES users(id), created INTEGER NOT NULL, expires INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0, redeemed_by TEXT REFERENCES users(id)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
      );
    `);
  }

  close() { this.db.close(); }

  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // 无签发人的邀请码只能由拥有本机数据目录权限的管理员在首次初始化时生成。
  issue(issuer: string | null) {
    return this.transaction(() => {
      if (issuer === null) {
        if (this.db.prepare("SELECT 1 FROM users LIMIT 1").get()) throw new SiteError("管理员已注册，请在账号管理中生成邀请码。");
        this.db.exec("DELETE FROM invites WHERE issuer IS NULL");
      } else if (!this.db.prepare("SELECT 1 FROM users WHERE id=? AND admin=1").get(issuer)) {
        throw new SiteError("仅管理员可以生成邀请码。", 403);
      }
      const code = randomBytes(18).toString("base64url");
      const now = Date.now();
      this.db.prepare("INSERT INTO invites (id,digest,hint,issuer,created,expires) VALUES (?,?,?,?,?,?)")
        .run(randomUUID(), digest(code), code.slice(-6), issuer, now, now + 7 * 86_400_000);
      return code;
    });
  }

  invites() {
    return this.db.prepare(`SELECT id, hint, created AS createdAt, expires AS expiresAt,
      CASE WHEN redeemed_by IS NOT NULL THEN 'used' WHEN revoked THEN 'revoked'
        WHEN expires <= ? THEN 'expired' ELSE 'active' END AS state
      FROM invites WHERE issuer IS NOT NULL ORDER BY created DESC`).all(Date.now());
  }

  revoke(id: string) {
    const result = this.db.prepare(`UPDATE invites SET revoked=1 WHERE id=? AND issuer IS NOT NULL
      AND redeemed_by IS NULL AND revoked=0 AND expires>?`).run(id, Date.now());
    if (!result.changes) throw new SiteError("邀请码不存在或已失效。", 409);
  }

  private start(userId: string) {
    const token = secret();
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(now);
    this.db.prepare("INSERT INTO sessions (digest,user_id,expires) VALUES (?,?,?)")
      .run(digest(token), userId, now + lifetime * 1000);
    return token;
  }

  user(token: string | undefined): SiteUser | null {
    if (!token) return null;
    const row = this.db.prepare(`SELECT u.id,u.username,u.admin FROM sessions s
      JOIN users u ON u.id=s.user_id WHERE s.digest=? AND s.expires>?`).get(digest(token), Date.now());
    return row ? { id: String(row.id), username: String(row.username), admin: row.admin === 1 } : null;
  }

  logout(token: string) {
    this.db.prepare("DELETE FROM sessions WHERE digest=?").run(digest(token));
  }

  private invite(code: string) {
    const row = this.db.prepare(`SELECT id,issuer FROM invites WHERE digest=? AND expires>?
      AND redeemed_by IS NULL AND revoked=0`).get(digest(code), Date.now());
    if (!row) throw new SiteError("邀请码无效、已使用或已过期。");
    return row;
  }

  async register(username: string, password: string, code: string) {
    if (!usernamePattern.test(username)) throw new SiteError("用户名需为 3–32 位，可用中文、英文字母、数字、下划线或连字符。");
    if (password.length < 10 || password.length > 128) throw new SiteError("密码需为 10–128 个字符。");
    this.invite(code);
    const salt = randomBytes(16).toString("hex");
    const hash = (await derive(password, salt)).toString("hex");
    return this.transaction(() => {
      // 密码计算期间邀请码可能已被另一请求使用或撤销。
      const invite = this.invite(code);
      if (this.db.prepare("SELECT 1 FROM users WHERE username=?").get(username)) throw new SiteError("该用户名已被使用。", 409);
      const id = randomUUID();
      this.db.prepare("INSERT INTO users (id,username,salt,password_hash,admin) VALUES (?,?,?,?,?)")
        .run(id, username, salt, hash, invite.issuer === null ? 1 : 0);
      this.db.prepare("UPDATE invites SET redeemed_by=? WHERE id=?").run(id, invite.id);
      return this.start(id);
    });
  }

  async login(username: string, password: string) {
    const invalid = () => new SiteError("用户名或密码错误。", 401);
    if (!usernamePattern.test(username) || !password || password.length > 128) throw invalid();
    const row = this.db.prepare("SELECT id,salt,password_hash FROM users WHERE username=?").get(username);
    if (!row) throw invalid();
    const key = String(row.id);
    const now = Date.now();
    let limit = this.attempts.get(key);
    if (!limit || limit.until <= now) {
      limit = { count: 0, until: now + 5 * 60_000 };
      this.attempts.set(key, limit);
    }
    if (limit.count >= 10) throw new SiteError("登录尝试过多，请 5 分钟后再试。", 429);
    limit.count++;
    const hash = await derive(password, String(row.salt));
    if (!timingSafeEqual(hash, Buffer.from(String(row.password_hash), "hex"))) throw invalid();
    this.attempts.delete(key);
    return this.start(key);
  }
}

const server = globalThis as typeof globalThis & { dlutSite?: SiteStore };
export function siteStore() {
  return server.dlutSite ??= new SiteStore(dataDir);
}
