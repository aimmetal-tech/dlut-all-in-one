import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { attachmentResponse, fetchAttachment, type NoticeArticle } from "./article.ts";
import { dataDir } from "../site/paths.ts";
import { enqueue, type Job } from "./jobs.ts";
import type { Database } from "../database.ts";
import { writePassages } from "./vectors.ts";

const root = () => process.env.ATTACHMENT_DIR || join(dataDir,"attachments");
type FileRef = {id:string;name:string;url:string;referer:string;title:string};
type Piece = {location:string;body:string};

export function publicDocument(title:string,name:string) {
  const description=title+" "+name;
  return /\.(?:pdf|docx?|xlsx?)$/i.test(name) &&
    /制度|规定|规则|办法|细则|手册|指南|流程|说明|章程|操作|要求|安排|排考|时间表|日程|课表/.test(description) &&
    !/名单|名册|成绩单|排名|公示|考生信息|考生表|答辩分组|个人|通讯录|报名表|申请表|登记表|统计表|汇总表|复试结果/.test(description);
}

export async function extractPublic(name:string,bytes:Uint8Array):Promise<Piece[]> {
  const { extract, ExtractInputKind }=await import("@xberg-io/xberg");
  const result=await extract({kind:ExtractInputKind.Bytes,filename:name,bytes},{
    useCache:false,disableOcr:true,extractionTimeoutSecs:30,pages:{extractPages:true},
    securityLimits:{maxContentSize:8_000_000,maxPages:500,maxTableCells:200000,maxNestingDepth:64},
  });
  const doc=result.results?.[0];
  if(!doc || result.errors?.length) throw Error("文件无法解析");
  const pages=doc.pages?.length?doc.pages.map(p=>({
    label:p.sheetName?"工作表 "+p.sheetName:"第 "+p.pageNumber+" 页",content:p.content
  })):[{label:"正文",content:doc.content??""}];
  // 名册及含个人标识的整份文件只归档，不将相邻行拆开交给模型。
  const privateData=/姓名|学号|身份证|准考证号|手机号码|联系方式|考生编号|学生名单|分数排名|考生成绩|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)(?:19|20)\d{6,}(?!\d)|[\w.+-]+@[\w.-]+/;
  if(privateData.test([name,doc.content,...pages.map(p=>p.content)].join("\n")))return [];
  const pieces:Piece[]=[];
  for(const {label,content} of pages) {
    let body="", start=1;
    const lines=content.replaceAll("\0","").split(/\r?\n/);
    function flush() {
      if(body.trim()) pieces.push({location:name+" · "+label+" · 第 "+start+" 行起",body:body.trim()});
      body="";
    }
    for(const [n,line] of lines.entries()){
      if(body.length+line.length>600)flush();
      if(!body) start=n+1;
      for(let i=0;i<line.length;i+=600) {
        if(i)flush();
        body+=line.slice(i,i+600)+"\n";
      }
    }
    flush();
  }
  return pieces;
}

async function storeOriginal(file:FileRef,folder:string,request:typeof fetch) {
  const result=await fetchAttachment(file,file.referer,request);
  if(result.status===303) return;
  const temp=join(folder,randomUUID()+".part");
  const hash=createHash("sha256");
  let size=0;
  try {
    await pipeline(Readable.fromWeb(result.body! as import("node:stream/web").ReadableStream<Uint8Array>),
      async function* (stream) {
        let prefix=Buffer.alloc(0);
        for await (const chunk of stream) {
          if(prefix.length<512) {
            prefix=Buffer.concat([prefix,chunk.subarray(0,512-prefix.length)]);
            if(/<!doctype\s+html|<html\b|<input[^>]*codeValue/i.test(prefix.toString())) throw Error("原站返回了网页");
          }
          hash.update(chunk);
          size+=chunk.byteLength;
          yield chunk;
        }
      },createWriteStream(temp,{flags:"wx",mode:0o600}));
    if(!size)throw Error("原站返回了空文件");
    const digest=hash.digest("hex");
    await rename(temp,join(folder,digest));
    return {digest,bytes:size,media:result.headers.get("content-type")??"application/octet-stream"};
  } finally {
    await rm(temp,{force:true});
  }
}

export async function archiveFiles(db:Database,job:Job,request=fetch,folder=root()) {
  const {key,version}=job;
  const files=await db.all<FileRef>(`SELECT a.*,n.title,n.url referer FROM attachments a
    JOIN notices n USING(key,version) WHERE a.key=$1 AND a.version=$2 AND a.state IN ('pending','retry')`,key,version);
  if(!files.length)return;
  await mkdir(folder,{recursive:true,mode:0o700});
  let failed=false;
  for(const file of files) {
    let state="archived",reason="",pieces:Piece[]=[];
    let saved:{digest:string;bytes:number;media:string}|undefined;
    try {
      const url=new URL(file.url);
      if(url.origin!==new URL(file.referer).origin || url.pathname!=="/system/_content/download.jsp" ||
         url.searchParams.get("wbfileid")!==file.id || url.searchParams.get("urltype")!=="news.DownloadAttachUrl")throw Error("不属于本篇附件");
      saved=await db.get<NonNullable<typeof saved>>(`SELECT f.* FROM files f JOIN attachments a USING(digest)
        JOIN notices n USING(key,version) WHERE a.url=$1 AND a.key<>$2 ORDER BY a.checked DESC LIMIT 1`,file.url,key);
      if(!saved) {
        await sleep(500);
        saved=await storeOriginal(file,folder,request);
      }
      if(!saved) { state="verification"; reason="自动验证未通过，需在学校原站完成验证"; }
    } catch {
      failed=job.attempts<3;
      state=failed?"retry":"failed"; reason="原站下载失败";
    }
    if(saved && saved.bytes<=32*1024*1024 && publicDocument(file.title,file.name)) {
      try {
        pieces=await extractPublic(file.name,await readFile(join(folder,saved.digest)));
        if(pieces.length)state="indexed";
        else reason="未发现适合检索的公开文本";
      } catch {
        reason="解析失败，仅归档";
      }
    }
    await db.transaction(async ()=>{
      if(saved)await db.run("INSERT INTO files VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",saved.digest,saved.bytes,saved.media,Date.now());
      await db.run("UPDATE attachments SET state=$1,digest=$2,reason=$3,checked=$4 WHERE key=$5 AND version=$6 AND id=$7",
        state,saved?.digest??null,reason,Date.now(),key,version,file.id);
      if(!pieces.length || !await db.get("SELECT 1 FROM notices WHERE key=$1 AND version=$2 FOR UPDATE",key,version))return;
      await writePassages(db,key,version,"attachment/"+file.id,pieces);

    });
  }
  if(failed) throw Error("部分附件待重试");
  await db.transaction(async()=>{
    if(!await db.get("SELECT 1 FROM notices WHERE key=$1 AND version=$2 FOR UPDATE",key,version))return;
    if(!await db.get("SELECT 1 FROM passages WHERE key=$1 AND version=$2 AND part<>'body'",key,version))return;
    // 附件晚于网页就绪。保留原抓取的静默标记，让旧版模型结果不能覆盖新证据。
    const next=await db.get(`INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot)
      SELECT key,hash,$1,'changed',silent,snapshot FROM notice_versions WHERE id=$2 RETURNING id,silent`,Date.now(),version);
    await db.run("UPDATE notices SET version=$1 WHERE key=$2",next!.id,key);
    await db.run("UPDATE attachments SET version=$1 WHERE key=$2 AND version=$3",next!.id,key,version);
    await db.run("UPDATE passages SET version=$1 WHERE key=$2 AND version=$3",next!.id,key,version);
    await db.run("UPDATE wiki_rules SET state='stale' WHERE id IN (SELECT rule_id FROM wiki_sources WHERE key=$1)",key);
    for(const task of ["events","wiki","vectors"] as const)await enqueue(db,task,key,next!.id,next!.silent?0:10);
  });
}

export async function archivedFile(db:Database,article:NoticeArticle,id:string,folder=root()) {
  const file=article.attachments.find(a=>a.id===id);
  if(article.stale || !file)return;
  const saved=await db.get(`SELECT a.digest FROM notices n JOIN attachments a USING(key,version)
    WHERE n.url=$1 AND NOT n.stale AND a.id=$2 AND a.url=$3 AND a.name=$4 AND a.digest IS NOT NULL`,article.url,id,file.url,file.name);
  if(!saved)return;
  const handle=await open(join(folder,saved.digest),"r").catch((error:NodeJS.ErrnoException)=>{
    if(error.code!=="ENOENT")throw error;
  });
  if(handle) return attachmentResponse(file.name,Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>);
}
