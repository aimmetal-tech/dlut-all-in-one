import { createHash } from "node:crypto";
import { database, type Database } from "../database.ts";
import { noticePath, sources, type Feed, type Notice } from "./feed.ts";
import { termsFor, search, type Search } from "./bm25.ts";
import { chunks, writePassages, syncVectors } from "./vectors.ts";
import type { Embedder } from "./embedding.ts";
import { enqueue } from "./jobs.ts";

export type { NoticeHit } from "./bm25.ts";
export type IndexedNotice = Notice & {
  key: string; text: string; version?: number;
  attachments: {id:string; name:string}[];
};
export type NoticeVersion = {
  id:number; key:string; hash:string; observed:number;
  kind:"new"|"changed"|"withdrawn"; silent:number;
};
const day = 86_400_000;
export const pollInterval = 300_000;
const fields = "key,source,title,date,url,text,attachments,version";

export class NoticeIndex {
  readonly db: Database;
  constructor(db = database()) { this.db = db; }

  read(key: string) {
    return this.db.get<IndexedNotice>("SELECT " + fields + " FROM notices WHERE key=$1",key);
  }

  // 列表只取元数据。与全文搜索分开限量，避免为浏览最新消息加载整库正文。
  list({source,from,to,limit}: Pick<Search,"source"|"from"|"to"> & {limit:number}) {
    return this.db.all<IndexedNotice>(`SELECT key,source,title,date,url,attachments,version,'' AS text FROM notices
      WHERE NOT stale AND ($1::text IS NULL OR source=$1 OR ($1='software' AND source LIKE 'ss-%'))
      AND date BETWEEN $2 AND $3 ORDER BY date DESC,key DESC LIMIT $4`,
      source??null,from??"",to??"9999-12-31",limit);
  }

  async evidence(key:string,version:number,words:string[]=[]){
    const docs=await this.db.all(`SELECT p.body,p.location,p.part FROM passages p JOIN notices n USING(key,version)
      WHERE p.key=$1 AND p.version=$2 AND NOT n.stale AND p.part<>'body' ORDER BY p.part,p.position`,key,version);
    const phrases=words.flatMap(w=>[w,...Array.from(w.matchAll(/(?=(\p{Script=Han}{2}))/gu),m=>m[1])]);
    const score=(t:string)=>phrases.reduce((n,w)=>n+Number(t.includes(w)),0);
    if(words.length)docs.sort((a,b)=>score(b.body)-score(a.body));
    return docs.slice(0,words.length?4:48).map(p=>p.location+"\n"+p.body).join("\n");
  }

  async hasContent() {
    return !!await this.db.get("SELECT 1 FROM notices WHERE version IS NOT NULL LIMIT 1");
  }

  async status() {
    const feeds = await this.db.all("SELECT * FROM feeds");
    const row = await this.db.get("SELECT bool_or(version IS NULL) missing, bool_or(stale) stale FROM notices");
    return {
      partial: feeds.length < Object.keys(sources).length || feeds.some(f=>f.archived===null || f.partial) || !!row?.missing,
      stale: feeds.some(f=>f.stale || f.checked<Date.now()-2*pollInterval) || !!row?.stale,
    };
  }

  async archiveDue() {
    const row=await this.db.get("SELECT count(*) AS fresh FROM feeds WHERE archived>$1",Date.now()-day);
    return row!.fresh !== Object.keys(sources).length;
  }

  search(input:Search, signal?:AbortSignal) { return search(this.db,input,signal); }
  syncVectors(client:Embedder,signal?:AbortSignal) { return syncVectors(this.db,client,signal); }
  async revision() {
    return (await this.db.get("SELECT coalesce(max(id),0) AS version FROM notice_versions"))!.version as number;
  }

  version(key:string) {
    return this.db.get<NoticeVersion>("SELECT id,key,hash,observed,kind,silent FROM notice_versions WHERE key=$1 ORDER BY id DESC LIMIT 1",key);
  }

  versions(key?:string,events?:{extractor:number;lease?:string}) {
    // 补查不读取退避中、暂停或已被他人领取的正文。实际执行前仍由队列原子领取。
    return this.db.all<NoticeVersion>(`SELECT v.id,v.key,hash,observed,kind,silent FROM notice_versions v
      LEFT JOIN notices n ON n.key=v.key
      LEFT JOIN jobs j ON j.task='events' AND j.key=v.key AND j.version=v.id
      WHERE ($1::text IS NULL OR v.key=$1) AND v.id=(SELECT max(id) FROM notice_versions WHERE key=v.key)
      AND (kind='withdrawn' OR n.stale=false)
      AND ($2::integer IS NULL OR (
        NOT EXISTS (SELECT 1 FROM consumed c WHERE c.key=v.key AND c.version=v.id)
        AND (j.id IS NULL OR j.extractor<$2 OR j.available<=$3 OR j.lease=$4)))
      ORDER BY silent,v.id`,key??null,events?.extractor,Date.now(),events?.lease);
  }

  async current(key:string,version:number) {
    return !!await this.db.get("SELECT 1 FROM notices WHERE key=$1 AND version=$2 AND NOT stale",key,version);
  }

  async facts(v:NoticeVersion,extractor:number,data?:string) {
    if(data) await this.db.run("INSERT INTO notice_facts VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",v.key,v.hash+":"+v.id,extractor,data);
    return (await this.db.get("SELECT facts FROM notice_facts WHERE key=$1 AND hash=$2 AND extractor=$3",v.key,v.hash+":"+v.id,extractor))?.facts as string|undefined;
  }

  // The SQLite catalog stored file names and ids only. A fresh original may supply
  // a missing download URL without changing the document version or an existing job.
  private async rememberFiles(key:string,version:number,files:{id:string;name:string;url?:string}[],priority:number) {
    let added = false;
    for (const file of files) {
      if (file.url && await this.db.run(`INSERT INTO attachments(key,version,id,name,url) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(key,version,id) DO NOTHING`,key,version,file.id,file.name,file.url)) added = true;
    }
    if (added) await enqueue(this.db,"archive",key,version,priority);
  }

  private async record(key:string,removed=false,files:{id:string;name:string;url?:string}[]=[]) {
    const article=(await this.read(key))!;
    const {version:previousId,...snapshot}=article;
    const previous=await this.version(key);
    const hash=createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    if(!removed && previous?.kind!=="withdrawn" && previous?.hash===hash) {
      await this.rememberFiles(key,previous.id,files,previous.silent?0:10);
      return;
    }
    const kind=removed?"withdrawn":previous && previous.kind!=="withdrawn"?"changed":"new";
    const row=await this.db.get(`INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot,listed)
      SELECT key,$2,$3,$4,CASE WHEN live OR $5 THEN 0 ELSE 1 END,$6,coalesce(listed,$3) FROM notices WHERE key=$1 RETURNING id,silent`,
      key,hash,Date.now(),kind,!!previousId,snapshot);
    const version:number=row!.id;
    await this.db.run(`UPDATE wiki_rules SET state='stale' WHERE state IN ('active','candidate')
      AND id IN (SELECT rule_id FROM wiki_sources WHERE key=$1)`,key);
    await this.db.run("DELETE FROM jobs WHERE key=$1",key);
    await enqueue(this.db,'events',key,version,!row!.silent?10:0);
    if(removed) return;
    const content=[snapshot.title,snapshot.text,...snapshot.attachments.map(f=>f.name)].join("\n");
    await this.db.run("UPDATE notices SET version=$1,live=false,terms=$2,size=$3,listed=NULL WHERE key=$4",
      version,termsFor(content),content.length,key);
    await this.rememberFiles(key,version,files,row!.silent?0:10);
    await writePassages(this.db,key,version,"body",chunks(snapshot).map(c=>({body:c.text,location:"正文",hash:c.hash})));
    await enqueue(this.db,"vectors",key,version,row!.silent?0:10);
    if(!key.startsWith("wechat/")) await enqueue(this.db,"wiki",key,version,row!.silent?0:10);
  }

  async merge(feeds:Feed[],archive:boolean) {
    const seen=new Set<string>();
    for (const feed of feeds) await this.db.transaction(async ()=>{
      const {source}=feed;
      const fresh=feed.status==="ok" && !feed.partial && feed.notices.length>0;
      const live=!archive && fresh && !!(await this.db.get("SELECT baseline FROM feeds WHERE source=$1 FOR UPDATE",source))?.baseline;
      for(const n of feed.notices) {
        const key=noticePath(n.url)?.slice("/notices/".length)??"wechat/"+n.url.split("/").at(-1);
        seen.add(key);
        const changed=await this.db.run(`INSERT INTO notices(key,source,title,date,url,live,terms,size,listed)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT(key) DO UPDATE SET title=excluded.title,date=excluded.date,url=excluded.url,source=excluded.source,
          live=excluded.live,listed=excluded.listed,stale=true,terms=excluded.terms,size=excluded.size
          WHERE (notices.title<>excluded.title AND NOT (excluded.source LIKE 'ss-%' AND right(excluded.title,3)='...'
            AND starts_with(notices.title,left(excluded.title,-3)))) OR notices.date<>excluded.date OR notices.url<>excluded.url OR notices.source<>excluded.source`,
          key,n.source,n.title,n.date,n.url,live,termsFor(n.title),n.title.length,Date.now());
        if (changed && key.startsWith("wechat/")) {
          await this.db.run("UPDATE notices SET stale=false WHERE key=$1",key);
          await this.record(key);
        }
      }
      if (archive && fresh) {
        const missing=await this.db.all("SELECT key FROM notices WHERE source=$1 AND NOT(key=ANY($2::text[])) FOR UPDATE",source,[...seen]);
        for(const {key} of missing) {
          await this.record(key,true);
          await this.db.run("DELETE FROM notices WHERE key=$1",key);
        }
      }
      const now=Date.now();
      await this.db.run(`INSERT INTO feeds VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(source) DO UPDATE SET checked=excluded.checked,
        archived=coalesce(excluded.archived,feeds.archived),partial=excluded.partial,stale=excluded.stale,
        baseline=feeds.baseline OR excluded.baseline`,source,now,archive&&fresh?now:null,
        !!feed.partial||feed.status==="unavailable",feed.status!=="ok",!archive&&fresh);
    });
    return seen;
  }

  async pending() {
    const now=Date.now();
    const rows=await this.db.all(`SELECT key FROM notices n WHERE key NOT LIKE 'wechat/%' AND
      (fetched IS NULL OR stale OR fetched<=$1 OR (fetched<=$2 AND EXISTS(
       SELECT 1 FROM agenda_queue q JOIN matter_sources s ON q.matter=s.matter AND s.current=1
       WHERE s.key=n.key AND q.state='ready' AND q.expires BETWEEN $3 AND $4)))
       ORDER BY live DESC,date DESC,key DESC`,now-day,now-pollInterval,now,now+day);
    return rows.map(r=>String(r.key));
  }

  save(key:string,text:string,files:{id:string;name:string;url?:string}[],title?:string) {
    return this.db.transaction(async ()=>{
      const changed=await this.db.run(`UPDATE notices SET text=$1,attachments=$2,fetched=$3,stale=false,
        title=coalesce($4,title) WHERE key=$5`,text,JSON.stringify(files.map(({id,name})=>({id,name}))),Date.now(),title??null,key);
      if (changed) await this.record(key,false,files);
    });
  }

  markStale(key:string) { return this.db.run("UPDATE notices SET stale=true WHERE key=$1",key); }
}

const local=globalThis as typeof globalThis & { dlutNoticesIndex?:NoticeIndex };
export function noticeIndex() { return local.dlutNoticesIndex ??= new NoticeIndex(); }
