import { database, type Database } from "../database.ts";
import { historyLimit, type ChatInput, type SavedTurn } from "./chat.ts";

export class ConversationStore {
  readonly db: Database;
  constructor(db = database()) { this.db = db; }

  private async snapshot(userId: string, limit: number | null) {
    const rows = await this.db.all<{revision:number;content:SavedTurn|null}>(
      "SELECT revision, content FROM conversations LEFT JOIN turns USING (user_id) WHERE user_id=$1 ORDER BY position DESC LIMIT $2", userId, limit);
    return { revision: rows[0]?.revision ?? 0, turns: rows.reverse().flatMap(r=>r.content ? [r.content] : []) };
  }

  read(userId: string) { return this.snapshot(userId, null); }

  async last(userId: string) {
    return (await this.snapshot(userId,1)).turns.at(-1);
  }

  async context(userId: string, revision: number, retry: boolean): Promise<ChatInput["history"] | null> {
    const current = await this.snapshot(userId, historyLimit + Number(retry));
    if (current.revision !== revision || (retry && !current.turns.length)) return null;
    if (retry) current.turns.pop();
    return current.turns.map(({ question, sources, answer, reusable },i) => ({
      ...(reusable && i === current.turns.length-1 ? { publicAnswer: answer } : {}),
      question,
      references: sources.map(({ href, number, title, date, files, version }) => ({
        ...(version ? { version } : {}),
        key: href.startsWith("/notices/") ? href.slice(9) : `wechat/${href.split("/").at(-1)}`,
        number, title, date, files: files.map(f => f.name),
      })),
    }));
  }

  private write(userId: string, revision: number, change: () => Promise<boolean>) {
    return this.db.transaction(async () => {
      await this.db.run("INSERT INTO conversations VALUES ($1,0) ON CONFLICT DO NOTHING",userId);
      const row = await this.db.get("SELECT revision FROM conversations WHERE user_id=$1 FOR UPDATE",userId);
      if (row!.revision !== revision || !await change()) return null;
      await this.db.run("UPDATE conversations SET revision=revision+1 WHERE user_id=$1",userId);
      return revision+1;
    });
  }

  save(userId: string, revision: number, turn: SavedTurn, retry: boolean) {
    return this.write(userId, revision, async () => {
      if (retry) return !!await this.db.run(
        "UPDATE turns SET content=$1 WHERE user_id=$2 AND position=(SELECT max(position) FROM turns WHERE user_id=$2) AND content->>'question'=$3",
        turn,userId,turn.question);
      await this.db.run("INSERT INTO turns VALUES($1,$2,$3)",userId,revision+1,turn);
      return true;
    });
  }

  reset(userId: string, revision: number) {
    return this.write(userId, revision, async () => {
      await this.db.run("DELETE FROM turns WHERE user_id=$1",userId);
      return true;
    });
  }
}

const local = globalThis as typeof globalThis & { dlutConversations?: ConversationStore };
export function conversationStore() {
  return local.dlutConversations ??= new ConversationStore();
}
