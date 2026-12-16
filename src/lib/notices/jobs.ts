import type { Database } from "../database.ts";

type Task = "events" | "archive" | "vectors" | "wiki";
export type Job = { id:number; task:Task; key:string; version:number; attempts:number; lease:string };

export async function enqueue(db:Database,task:Task,key:string,version:number,priority:number) {
  await db.run(`INSERT INTO jobs(task,key,version,priority) VALUES($1,$2,$3,$4)
    ON CONFLICT(task,key) DO UPDATE SET version=excluded.version,priority=excluded.priority,available=0,attempts=0,lease=NULL
    WHERE jobs.version<=excluded.version`,task,key,version,priority);
}

// 领取和提交分离，远程读取或模型调用期间不占用数据库事务。
export async function drain(db:Database,task:Task,run:(job:Job)=>Promise<void>) {
  for (;;) {
    const now=Date.now();
    const job=await db.get<Job>(`UPDATE jobs SET lease=$1,available=$2,attempts=attempts+1
      WHERE id=(SELECT id FROM jobs WHERE task=$3 AND available<=$4
        ORDER BY priority DESC,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,
      crypto.randomUUID(),now+300000,task,now);
    if(!job) return;
    try {
      await run(job);
      await db.run("DELETE FROM jobs WHERE id=$1 AND lease=$2",job.id,job.lease);
    } catch {
      console.warn("通知任务未完成",task,job.key,job.attempts);
      await db.run("UPDATE jobs SET lease=NULL,available=$1 WHERE id=$2 AND lease=$3",
        Date.now()+Math.min(3600000,30000*2**Math.min(job.attempts,7)),job.id,job.lease);
    }
  }
}
