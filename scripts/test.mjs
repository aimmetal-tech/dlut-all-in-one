import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Database } from "../backend/runtime/lib/database.ts";

let container;
let url=process.env.TEST_DATABASE_URL;
const docker=(...args)=>execFileSync("docker",args,{encoding:"utf8"}).trim();
try {
  if (!url) {
    const password=randomBytes(24).toString("hex");
    container=docker("run","--rm","-d","--publish","127.0.0.1::5432","-e","POSTGRES_PASSWORD="+password,
      "--tmpfs","/var/lib/postgresql/data","pgvector/pgvector:pg17-bookworm");
    const host=docker("port",container,"5432/tcp");
    url="postgresql://postgres:"+password+"@"+host+"/postgres";
    for(let i=0;i<60;i++){
      const db=new Database(url);
      try {await db.get("SELECT 1");break;} catch(e){if(i===59)throw e;await sleep(300);}
      finally{await db.close();}
    }
  }
  const db=new Database(url);
  try {await db.run("CREATE EXTENSION IF NOT EXISTS vector");} finally{await db.close();}
  const args=process.argv.slice(2);
  if (!args.length || args[0]==="--backend") {
    // Never migrate a supplied test database's existing schema.
    const schema = "pytest_"+randomBytes(8).toString("hex");
    const admin = new Database(url);
    const scoped = new URL(url);
    scoped.searchParams.set("options","-csearch_path="+schema+",public");
    try {
      await admin.run("CREATE SCHEMA "+schema);
      const r=spawnSync(process.execPath,["scripts/backend.mjs","test",...args.slice(1)],
        {stdio:"inherit",env:{...process.env,TEST_DATABASE_URL:scoped.href,DLUT_TEST_SCHEMA:schema,DATABASE_URL:"",
          LLM_API_KEY:"",LLM_BASE_URL:"",EMBEDDING_API_KEY:"",DLUT_QQ_TOKEN:"",COZELOOP_TRACING:"false",COZELOOP_CAPTURE_CONTENT:"false"}});
      if(r.error)throw r.error;
      if(r.status!==0)process.exitCode=r.status??1;
    } finally {
      await admin.run("DROP SCHEMA "+schema+" CASCADE");
      await admin.close();
    }
  }
  if (args[0]!=="--backend") {
  const result=spawnSync(process.execPath,["--test","--test-concurrency=4",...(args.length?args:["tests/*.test.ts"])],
    {stdio:"inherit",env:{...process.env,TEST_DATABASE_URL:url,DATABASE_URL:"",LLM_API_KEY:"",LLM_BASE_URL:"",EMBEDDING_API_KEY:"",DLUT_QQ_TOKEN:"",
      COZELOOP_TRACING:"false",COZELOOP_CAPTURE_CONTENT:"false",COZELOOP_API_TOKEN:"",COZELOOP_API_BASE_URL:"",COZELOOP_WORKSPACE_ID:"",COZELOOP_TRACING_SAMPLING_RATE:""}});
  if(result.error)throw result.error;
  if(result.status!==0)process.exitCode=result.status??1;
  }
} finally {
  if(container)docker("stop","-t","2",container);
}
