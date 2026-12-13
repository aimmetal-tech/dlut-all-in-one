import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "../site/paths.ts";
import { historyLimit, type ChatInput, type SavedTurn } from "./chat.ts";

export class ConversationStore {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "conversations.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS conversations (
        user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        user_id TEXT NOT NULL, position INTEGER NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY (user_id, position)
      );
    `);
  }

  close() { this.db.close(); }

  private snapshot(userId: string, limit: number) {
    // 同一条查询读取版本和轮次，清空后仍保留版本，防止在途回答写回。
    const rows = this.db.prepare(`SELECT revision, content FROM conversations
      LEFT JOIN turns USING (user_id) WHERE user_id=? ORDER BY position DESC LIMIT ?`)
      .all(userId, limit) as { revision: number; content: string | null }[];
    const turns: SavedTurn[] = [];
    for (const { content } of rows.reverse()) {
      if (content !== null) turns.push(JSON.parse(content));
    }
    return { revision: rows[0]?.revision ?? 0, turns };
  }

  read(userId: string) {
    return this.snapshot(userId, -1);
  }

  context(userId: string, revision: number, retry: boolean): ChatInput["history"] | null {
    const current = this.snapshot(userId, historyLimit + Number(retry));
    if (current.revision !== revision || (retry && !current.turns.length)) return null;
    if (retry) current.turns.pop();
    return current.turns.map(({ question, sources }) => ({
      question,
      references: sources.map(({ href, number, title, date, files }) => ({
        key: href.startsWith("/notices/") ? href.slice(9) : `wechat/${href.split("/").at(-1)}`,
        number, title, date, files: files.map(f => f.name),
      })),
    }));
  }

  private write(userId: string, revision: number, change: () => boolean) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT revision FROM conversations WHERE user_id=?").get(userId);
      if ((row?.revision ?? 0) !== revision || !change()) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db.prepare(`INSERT INTO conversations (user_id, revision) VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision`).run(userId, revision + 1);
      this.db.exec("COMMIT");
      return revision + 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  save(userId: string, revision: number, turn: SavedTurn, retry: boolean) {
    return this.write(userId, revision, () => {
      if (retry) {
        const last = this.db.prepare(`SELECT position, content FROM turns
          WHERE user_id=? ORDER BY position DESC LIMIT 1`).get(userId);
        if (!last || JSON.parse(String(last.content)).question !== turn.question) return false;
        this.db.prepare("UPDATE turns SET content=? WHERE user_id=? AND position=?")
          .run(JSON.stringify(turn), userId, last.position);
      } else {
        this.db.prepare("INSERT INTO turns (user_id, position, content) VALUES (?, ?, ?)")
          .run(userId, revision + 1, JSON.stringify(turn));
      }
      return true;
    });
  }

  reset(userId: string, revision: number) {
    return this.write(userId, revision, () => {
      this.db.prepare("DELETE FROM turns WHERE user_id=?").run(userId);
      return true;
    });
  }
}

const local = globalThis as typeof globalThis & { dlutConversations?: ConversationStore };
export function conversationStore() {
  return local.dlutConversations ??= new ConversationStore(dataDir);
}
