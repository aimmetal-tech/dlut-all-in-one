import { database, type Database } from "../database.ts";
import { historyLimit, type ChatInput, type ConversationSummary, type SavedTurn } from "./chat.ts";

export class ConversationStore {
  readonly db: Database;
  readonly id: string;
  constructor(db = database(), id = "default") { this.db = db; this.id = id; }

  get channel(): `web:${string}` {
    return `web:${this.id}`;
  }

  list(userId: string) {
    return this.db.all<ConversationSummary>(`SELECT c.id, c.revision, first_turn.title,
        floor(extract(epoch FROM c.updated_at)*1000)::bigint AS "updatedAt"
      FROM conversations c CROSS JOIN LATERAL (
        SELECT left(trim(content->>'question'),48) AS title FROM turns
        WHERE user_id=c.user_id AND conversation_id=c.id ORDER BY position LIMIT 1
      ) first_turn
      WHERE c.user_id=$1 ORDER BY c.updated_at DESC,c.id`, userId);
  }

  private async snapshot(userId: string, limit: number | null) {
    const rows = await this.db.all<{revision:number;content:SavedTurn|null;first_position:number|null}>(
      `SELECT c.revision,t.content,(SELECT min(position) FROM turns WHERE user_id=$1 AND conversation_id=$2) AS first_position
        FROM conversations c LEFT JOIN turns t
        ON t.user_id=c.user_id AND t.conversation_id=c.id
        WHERE c.user_id=$1 AND c.id=$2 ORDER BY t.position DESC LIMIT $3`,userId,this.id,limit);
    const revision=rows[0]?.revision ?? 0;
    // 重答保留位置，清空后第一轮从新的 revision + 1 开始，超过六轮后仍能定位同一会话。
    const firstPosition=rows[0]?.first_position ?? revision+1;
    return { revision, firstPosition, turns: rows.reverse().flatMap(r=>r.content ? [r.content] : []) };
  }

  async read(userId: string) {
    const {revision,turns}=await this.snapshot(userId,null);
    return {revision,turns};
  }

  async last(userId: string) {
    return (await this.snapshot(userId,1)).turns.at(-1);
  }

  async context(userId: string, revision: number, retry: boolean): Promise<ChatInput["history"] | null> {
    return (await this.prepare(userId,revision,retry))?.history ?? null;
  }

  async prepare(userId: string, revision: number, retry: boolean) {
    const current = await this.snapshot(userId, historyLimit + Number(retry));
    if (current.revision !== revision || (retry && !current.turns.length)) return null;
    if (retry) current.turns.pop();
    const history = current.turns.map(({ question, sources, answer, reusable },i) => ({
      ...(reusable && i === current.turns.length-1 ? { publicAnswer: answer } : {}),
      question,
      references: sources.map(({ href, number, title, date, files, version }) => ({
        ...(version ? { version } : {}),
        key: href.startsWith("/notices/") ? href.slice(9) : `wechat/${href.split("/").at(-1)}`,
        number, title, date, files: files.map(f => f.name),
      })),
    }));
    return {history,firstPosition:current.firstPosition};
  }

  private write(userId: string, revision: number, change: () => Promise<boolean>) {
    return this.db.transaction(async () => {
      await this.db.run("INSERT INTO conversations(user_id,id,revision) VALUES ($1,$2,0) ON CONFLICT DO NOTHING",userId,this.id);
      const row = await this.db.get("SELECT revision FROM conversations WHERE user_id=$1 AND id=$2 FOR UPDATE",userId,this.id);
      if (row!.revision !== revision || !await change()) return null;
      await this.db.run("UPDATE conversations SET revision=revision+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",userId,this.id);
      return revision+1;
    });
  }

  save(userId: string, revision: number, turn: SavedTurn, retry: boolean) {
    return this.write(userId, revision, async () => {
      if (retry) return !!await this.db.run(
        `UPDATE turns SET content=$1 WHERE user_id=$2 AND conversation_id=$3 AND position=(
          SELECT max(position) FROM turns WHERE user_id=$2 AND conversation_id=$3) AND content->>'question'=$4`,
        turn,userId,this.id,turn.question);
      await this.db.run("INSERT INTO turns(user_id,conversation_id,position,content) VALUES($1,$2,$3,$4)",userId,this.id,revision+1,turn);
      return true;
    });
  }

  reset(userId: string, revision: number) {
    return this.write(userId, revision, async () => {
      await this.db.run("DELETE FROM turns WHERE user_id=$1 AND conversation_id=$2",userId,this.id);
      await this.db.run('DELETE FROM proposals WHERE "user"=$1 AND channel=$2',userId,this.channel);
      await this.db.run('DELETE FROM commands WHERE "user"=$1 AND starts_with(token,$2)',userId,this.channel+":");
      return true;
    });
  }
}

const local = globalThis as typeof globalThis & { dlutConversations?: ConversationStore };
export function conversationStore() {
  return local.dlutConversations ??= new ConversationStore();
}
