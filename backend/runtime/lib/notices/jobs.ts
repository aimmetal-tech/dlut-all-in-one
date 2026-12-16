import type { Database } from "../database.ts";
import { extractor, FactError } from "../agent/proactive/facts.ts";

type Task = "events" | "archive" | "vectors" | "wiki";
export type Job = { id:number; task:Task; key:string; version:number; attempts:number; lease:string; failure:string|null };
const maxFactAttempts = 3;

export async function enqueue(db:Database,task:Task,key:string,version:number,priority:number) {
  // 全量补查也走这里。同一版本不能重置正在执行的租约、退避时间或暂停状态。
  await db.run(`INSERT INTO jobs(task,key,version,priority) VALUES($1,$2,$3,$4)
    ON CONFLICT(task,key) DO UPDATE SET version=excluded.version,priority=excluded.priority,
      available=0,attempts=0,lease=NULL,failure=NULL,extractor=0
    WHERE jobs.version<excluded.version OR (jobs.version=excluded.version AND jobs.task<>'events')`,task,key,version,priority);
}

export async function retryExtraction(db:Database,version:number) {
  return await db.run(`UPDATE jobs SET available=0,attempts=0,failure=NULL
    WHERE task='events' AND version=$1 AND available IS NULL AND lease IS NULL`,version);
}

// 领取和提交分离，远程读取或模型调用期间不占用数据库事务。
// only 限制补查只能领取所选版本，不能借用其他进程的租约或处理其后的新版本。
export async function drain(db:Database,task:Task,run:(job:Job)=>Promise<void>,only?:Pick<Job,"key"|"version">) {
  const revision = task==="events" ? extractor : 0;
  do {
    const now=Date.now();
    const job=await db.get<Job>(`UPDATE jobs SET lease=$1,available=$2,extractor=$5,
        failure=CASE WHEN extractor<$5 THEN NULL ELSE failure END,
        attempts=CASE WHEN extractor<$5 THEN 1 ELSE attempts+1 END
      WHERE id=(SELECT id FROM jobs WHERE task=$3
        AND ((extractor=$5 AND available<=$4) OR (extractor<$5 AND (lease IS NULL OR available<=$4)))
        AND ($6::text IS NULL OR (key=$6 AND version=$7))
        ORDER BY priority DESC,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,
      crypto.randomUUID(),now+300000,task,now,revision,only?.key,only?.version);
    if(!job) return;
    try {
      await run(job);
      // 重试时可能暂无用户、原文过期或历史条目不再匹配。未消费的版本保留此前的
      // 失败次数，沿用此次租约的到期时间再检查，既不算新失败也不清零。
      if (task==="events" && job.failure && await db.run(`UPDATE jobs SET lease=NULL,attempts=attempts-1
        WHERE id=$1 AND lease=$2 AND NOT EXISTS (
          SELECT 1 FROM consumed c WHERE c.key=jobs.key AND c.version=jobs.version)`,job.id,job.lease)) continue;
      await db.run("DELETE FROM jobs WHERE id=$1 AND lease=$2",job.id,job.lease);
    } catch (error) {
      const failure = task==="events" && error instanceof FactError ? error.reason : null;
      const paused = failure!==null && job.attempts>=maxFactAttempts;
      const retryAt = paused ? null : Date.now()+Math.min(3600000,30000*2**Math.min(job.attempts,7));
      const updated = await db.run("UPDATE jobs SET lease=NULL,available=$1,failure=$2 WHERE id=$3 AND lease=$4",
        retryAt,failure,job.id,job.lease);
      if (updated && failure) {
        console.warn(JSON.stringify({event:"notice_extraction_failed",key:job.key,version:job.version,
          extractor:revision,attempt:job.attempts,reason:failure,paused,retryAt}));
      } else if (updated) console.warn("通知任务未完成",task,job.key,job.attempts);
    }
  } while (!only);
}
