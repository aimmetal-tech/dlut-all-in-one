import { AsyncLocalStorage } from "node:async_hooks";
import pg, { type PoolClient, type QueryResultRow } from "pg";

// 毫秒时间戳、计数和版本号使用 int8，传给浏览器前保持为安全整数。
pg.types.setTypeParser(20, value => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError("数据库整数超出安全范围");
  return number;
});

export class Database {
  private readonly pool: pg.Pool;
  private readonly session = new AsyncLocalStorage<PoolClient>();

  constructor(url = process.env.DATABASE_URL, schema = process.env.DLUT_TEST_SCHEMA || "public") {
    if (!url) throw new Error("请配置 DATABASE_URL 并运行 pnpm db:migrate");
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error("无效的 PostgreSQL schema");
    this.pool = new pg.Pool({
      connectionString: url, options: "-c search_path=" + schema + ",public",
      max: 8, connectionTimeoutMillis: 5000, allowExitOnIdle: true,
    });
    this.pool.on("error", () => console.error("PostgreSQL 空闲连接中断"));
  }

  async all<Row extends QueryResultRow = QueryResultRow>(sql: string, ...args: unknown[]): Promise<Row[]> {
    return (await (this.session.getStore() ?? this.pool).query<Row>(sql, args)).rows;
  }

  async get<Row extends QueryResultRow = QueryResultRow>(sql: string, ...args: unknown[]): Promise<Row | undefined> {
    return (await this.all<Row>(sql, ...args))[0];
  }

  async run(sql: string, ...args: unknown[]) {
    return (await (this.session.getStore() ?? this.pool).query(sql, args)).rowCount;
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.session.getStore()) return work();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.session.run(client, work);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  close() { return this.pool.end(); }
}

const local = globalThis as typeof globalThis & { dlutDatabase?: Database };
export function database() {
  return local.dlutDatabase ??= new Database();
}
