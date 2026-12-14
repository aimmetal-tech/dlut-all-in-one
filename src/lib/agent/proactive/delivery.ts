import type { IndexedNotice, NoticeIndex } from "../../notices/index.ts";
import type { Reference } from "../chat.ts";
import type { Model } from "../model.ts";
import { deadlineAt, extractFacts, type Facts } from "./facts.ts";
import { followsNotice, personalReason } from "./match.ts";
import type { PushStore } from "./store.ts";

const day = 86_400_000;
type Reason = { ids: string[]; personal: boolean; facts: Facts };
type Job = { user: string; key: string; reasons: string; qq: string; discovered: number };

export async function processEvents(store: PushStore, index: NoticeIndex, model: Model, now = Date.now()) {
  const { db } = store;
  const jobs: [string,string,number,string,string][] = [];
  const done: string[] = [];
  for (const event of index.readyEvents(now)) {
    const { key, discovered } = event;
    const notice = index.read(key)!;
    const recipients = db.prepare("SELECT user,version FROM bindings WHERE enabled=1 AND since<=?").all(discovered);
    try {
      if (recipients.length) {
        const facts: Facts = event.facts ? JSON.parse(event.facts) : await extractFacts(notice, model);
        if (!event.facts) index.extracted(key, JSON.stringify(facts));
        const reviewed = new Map<string,boolean>();
        let incomplete = false;
        for (const recipient of recipients) {
          const user = String(recipient.user);
          const ids = [];
          for (const follow of store.follows(user,now)) {
            if (follow.created > discovered) continue;
            if (!reviewed.has(follow.text)) {
              try {
                reviewed.set(follow.text, await followsNotice(follow,notice,facts,model));
              } catch {
                incomplete = true;
                continue;
              }
            }
            if (reviewed.get(follow.text)) ids.push(follow.id);
          }
          const personal = !key.startsWith("wechat/") && !!personalReason(store.profile(user),facts,now);
          if (personal || ids.length) jobs.push([user,key,discovered,JSON.stringify({ ids, personal, facts }),String(recipient.version)]);
        }
        if (incomplete) {
          console.warn("关注语义复核未完成",key);
          continue;
        }
      }
      done.push(key);
    } catch {
      // 不让单篇模型失败阻塞本轮其他通知，下轮沿用已核验的公开事实。
      console.warn("主动通知分析未完成", key);
    }
  }
  store.transaction(() => {
    const enqueue = db.prepare(`INSERT OR IGNORE INTO queue(user,key,discovered,reasons)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM bindings WHERE version=? AND enabled=1)`);
    for (const job of jobs) enqueue.run(...job);
  });
  for (const key of done) index.processed(key);
}

export function reference(n: IndexedNotice, number: number): Reference {
  return { key: n.key, date: n.date, title: n.title, files: n.attachments.map(a => a.name), number };
}

export function outgoing(store: PushStore, bot: string, qq: string, user: string, question: string,
  refs: Reference[], text: string, now: number) {
  const id = crypto.randomUUID();
  store.db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,NULL,'sending',?)")
    .run(id,user,bot,qq,question,JSON.stringify(refs),now);
  return { id, qq, text };
}

export function claim(store: PushStore, index: NoticeIndex, bot: string, now = Date.now()) {
  const { db } = store;
  return store.transaction(() => {
    // 领取后失联时不能断言 QQ 未发送，保留任务供迟到回执核对。
    db.prepare("UPDATE messages SET state='unknown' WHERE state='sending' AND stamp<=?").run(now-120_000);
    db.prepare("UPDATE queue SET state='unknown' WHERE state='sending' AND batch IN (SELECT id FROM messages WHERE state='unknown')").run();
    db.prepare("UPDATE queue SET state='expired' WHERE state='ready' AND discovered<=?").run(now-day);
    const hour = (new Date(now).getUTCHours()+8)%24;
    if (hour < 8 || hour >= 22) return;
    const jobs = db.prepare(`SELECT q.*,b.qq FROM queue q JOIN bindings b USING(user)
      WHERE state='ready' AND available<=? AND b.bot=? AND enabled=1
      AND NOT EXISTS (SELECT 1 FROM queue busy WHERE busy.user=q.user AND busy.state='sending')
      ORDER BY q.user,q.discovered,q.rowid`).all(now,bot) as Job[];
    const selected: { job: Job; notice: IndexedNotice; text: string; ids: string[] }[] = [];
    const reserved = new Set<string>();
    for (const job of jobs) {
      const { key,user } = job;
      if (selected.length && selected[0].job.user !== user) break;
      const notice = index.read(key);
      const { facts, ids, personal } = JSON.parse(job.reasons) as Reason;
      const active = store.follows(user,now).filter(f => ids.includes(f.id));
      const matches = active.filter(f => !reserved.has(f.id));
      const reason = personal && personalReason(store.profile(user),facts,now);
      if (!reason && active.length && !matches.length) continue;
      const end = notice && deadlineAt(facts.deadline || facts.event,notice.date);
      if (!notice || (end !== undefined && end <= now) || (!matches.length && !reason)) {
        db.prepare("UPDATE queue SET state='cancelled' WHERE user=? AND key=?").run(user,key);
        continue;
      }
      const reasons = [reason,matches.length && "匹配关注：" + matches.map(f => f.text).join("、")].filter(Boolean);
      const attachment = notice.attachments.length && /附件/.test(notice.text) && !facts.courses.length;
      const text = [notice.title,reasons.join("，"),facts.action, facts.start && "开始：" + facts.start,
        facts.event && "活动：" + facts.event, facts.deadline && "截止：" + facts.deadline,
        attachment && "具体安排请查阅附件",notice.url].filter(Boolean).join("\n");
      for (const f of matches) if (f.once) reserved.add(f.id);
      selected.push({job,notice,text,ids:matches.map(f => f.id)});
    }
    if (!selected.length) return;
    const { qq,user } = selected[0].job;
    const refs = selected.map(({notice},i) => reference(notice,i+1));
    const text = selected.map((item,i) => (selected.length > 1 ? (i+1)+". " : "") + item.text).join("\n\n");
    const result = outgoing(store,bot,qq,user,refs.map(r => r.title).join("、"),refs,text,now);
    for (const {job,ids} of selected) {
      db.prepare(`UPDATE queue SET state='sending',batch=?,attempts=attempts+1,
        reasons=json_set(reasons,'$.ids',json(?)) WHERE user=? AND key=?`).run(result.id,JSON.stringify(ids),user,job.key);
    }
    return result;
  });
}

export function receipt(store: PushStore, bot: string, id: string, status: "sent"|"failed"|"unknown",
  message: string | null, now = Date.now()) {
  const { db } = store;
  return store.transaction(() => {
    const row = db.prepare("SELECT * FROM messages WHERE id=? AND bot=?").get(id,bot);
    if (!row || row.state === "sent" || row.state === "failed") return;
    db.prepare("UPDATE messages SET message=?,state=?,stamp=? WHERE id=?").run(message,status,now,id);
    if (status === "sent") {
      db.prepare(`DELETE FROM follows WHERE user=? AND once_only=1 AND id IN
        (SELECT value FROM queue,json_each(queue.reasons,'$.ids') WHERE batch=?)`).run(row.user,id);
    }
    db.prepare(`UPDATE queue SET state=CASE WHEN ?='failed' AND attempts<3 THEN 'ready' ELSE ? END,
      available=? WHERE batch=?`).run(status,status,now+60_000,id);
  });
}
