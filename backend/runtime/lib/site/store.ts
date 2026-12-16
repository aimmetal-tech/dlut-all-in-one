import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { database, type Database } from "../database.ts";
import { maxPasswordLength, registrationPasswordError, usernameError } from "./credentials.ts";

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
  readonly db: Database;
  private attempts = new Map<string, { count: number; until: number }>();

  constructor(db = database()) { this.db = db; }

  // 无签发人的邀请码只能由拥有本机数据目录权限的管理员在首次初始化时生成。
  async issue(issuer: string | null) {
    return await this.db.transaction(async () => {
      if (issuer === null) {
        await this.db.run('SELECT pg_advisory_xact_lock(12092159)');
        if (await this.db.get(`SELECT 1 FROM users LIMIT 1`)) throw new SiteError("管理员已注册，请在账号管理中生成邀请码。");
        await this.db.run("DELETE FROM invites WHERE issuer IS NULL");
      } else if (!await this.db.get(`SELECT 1 FROM users WHERE id=$1 AND admin=1`, issuer)) {
        throw new SiteError("仅管理员可以生成邀请码。", 403);
      }
      const code = randomBytes(18).toString("base64url");
      const now = Date.now();
      await this.db.run(`INSERT INTO invites (id,digest,hint,issuer,created,expires) VALUES ($1,$2,$3,$4,$5,$6)`, randomUUID(), digest(code), code.slice(-6), issuer, now, now + 7 * 86_400_000);
      return code;
    });
  }

  async invites() {
    return await this.db.all(`SELECT id, hint, created AS "createdAt", expires AS "expiresAt",
      CASE WHEN redeemed_by IS NOT NULL THEN 'used' WHEN revoked=1 THEN 'revoked'
        WHEN expires <= $1 THEN 'expired' ELSE 'active' END AS state
      FROM invites WHERE issuer IS NOT NULL ORDER BY created DESC`, Date.now());
  }

  async revoke(id: string) {
    const result = await this.db.run(`UPDATE invites SET revoked=1 WHERE id=$1 AND issuer IS NOT NULL
      AND redeemed_by IS NULL AND revoked=0 AND expires>$2`, id, Date.now());
    if (!result) throw new SiteError("邀请码不存在或已失效。", 409);
  }

  private async start(userId: string) {
    const token = secret();
    const now = Date.now();
    await this.db.run(`DELETE FROM sessions WHERE expires<=$1`, now);
    await this.db.run(`INSERT INTO sessions (digest,user_id,expires) VALUES ($1,$2,$3)`, digest(token), userId, now + lifetime * 1000);
    return token;
  }

  async user(token: string | undefined): Promise<SiteUser | null> {
    if (!token) return null;
    const row = await this.db.get(`SELECT u.id,u.username,u.admin FROM sessions s
      JOIN users u ON u.id=s.user_id WHERE s.digest=$1 AND s.expires>$2`, digest(token), Date.now());
    return row ? { id: String(row.id), username: String(row.username), admin: row.admin === 1 } : null;
  }

  async logout(token: string) {
    await this.db.run(`DELETE FROM sessions WHERE digest=$1`, digest(token));
  }

  private async invite(code: string) {
    const row = await this.db.get(`SELECT id,issuer FROM invites WHERE digest=$1 AND expires>$2
      AND redeemed_by IS NULL AND revoked=0 FOR UPDATE`, digest(code), Date.now());
    if (!row) throw new SiteError("邀请码无效、已使用或已过期。");
    return row;
  }

  async register(username: string, password: string, code: string) {
    const error = usernameError(username) ?? registrationPasswordError(password);
    if (error) throw new SiteError(error);
    await this.invite(code);
    const salt = randomBytes(16).toString("hex");
    const hash = (await derive(password, salt)).toString("hex");
    return await this.db.transaction(async () => {
      // 密码计算期间邀请码可能已被另一请求使用或撤销。
      await this.db.run("SELECT pg_advisory_xact_lock(12092159)");
      const invite = await this.invite(code);
      if (await this.db.get(`SELECT 1 FROM users WHERE lower(username)=lower($1)`, username)) throw new SiteError("该用户名已被使用。", 409);
      const id = randomUUID();
      await this.db.run(`INSERT INTO users (id,username,salt,password_hash,admin) VALUES ($1,$2,$3,$4,$5)`, id, username, salt, hash, invite.issuer === null ? 1 : 0);
      await this.db.run(`UPDATE invites SET redeemed_by=$1 WHERE id=$2`, id, invite.id);
      return await this.start(id);
    });
  }

  async login(username: string, password: string) {
    const invalid = () => new SiteError("用户名或密码错误。", 401);
    if (usernameError(username) || !password || password.length > maxPasswordLength) throw invalid();
    const row = await this.db.get(`SELECT id,salt,password_hash FROM users WHERE lower(username)=lower($1)`, username);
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
    return await this.start(key);
  }
}

const server = globalThis as typeof globalThis & { dlutSite?: SiteStore };
export function siteStore() {
  return server.dlutSite ??= new SiteStore();
}
