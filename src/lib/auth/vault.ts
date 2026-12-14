import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AuthError } from "./cas.ts";
import type { AuthStatus } from "./types.ts";

type Credentials = { username: string; password: string; paused: boolean };

// 文件依次存放 12 字节随机 IV、16 字节认证标签和密文。用户目录名是服务端生成的 UUID。
export class CredentialVault {
  private file: string;
  private owner: Buffer;
  private key?: Buffer;
  private encrypted?: Buffer;
  state: AuthStatus["autoLogin"];

  constructor(directory: string, secret: string | undefined) {
    this.file = join(directory, "credentials.enc");
    this.owner = Buffer.from(basename(directory));
    if (secret) {
      const key = Buffer.from(secret, "base64");
      if (key.length === 32 && key.toString("base64") === secret) {
        this.key = key;
        this.state = "off";
      }
    }
  }

  async load() {
    this.encrypted = await readFile(this.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!this.encrypted) return;
    const saved = this.read();
    this.state = !saved ? "unavailable" : saved.paused ? "paused" : "on";
  }

  read(): Credentials | undefined {
    const data = this.encrypted;
    if (!this.key || !data || data.length <= 28) return;
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
    decipher.setAAD(this.owner);
    decipher.setAuthTag(data.subarray(12, 28));
    const bytes = decipher.update(data.subarray(28));
    try {
      decipher.final();
    } catch {
      // 密钥错误或密文损坏，保留原文件，仍允许用户主动删除。
      return;
    }
    return JSON.parse(bytes.toString("utf8"));
  }

  seal(value: Credentials) {
    if (!this.key || this.state === "unavailable") throw new AuthError("自动登录不可用，请取消勾选后重试。");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.owner);
    const data = cipher.update(JSON.stringify(value));
    cipher.final();
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }

  async save(data: Buffer, paused = false) {
    const temp = `${this.file}.${process.pid}.tmp`;
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, this.file);
      this.encrypted = data;
      this.state = paused ? "paused" : "on";
    } finally {
      await rm(temp, { force: true });
    }
  }

  async pause() {
    if (this.state !== "on") return;
    const saved = this.read()!;
    await this.save(this.seal({ ...saved, paused: true }), true);
  }

  async forget() {
    await rm(this.file, { force: true });
    this.encrypted = undefined;
    this.state = this.key ? "off" : undefined;
  }
}
