// Development keeps all three listeners on loopback, including on Windows hosts without nginx.
import { spawn } from "node:child_process";
import { existsSync,readFileSync } from "node:fs";
import { createServer,request } from "node:http";
import { connect } from "node:net";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

const mode=process.argv[2];
if (!["dev","start"].includes(mode)) throw new Error("dev | start");
const python=resolve("backend/.venv",process.platform==="win32"?"Scripts/python.exe":"bin/python");
if (!existsSync(python)) throw new Error("请先执行 uv sync --project backend --frozen");
const host="127.0.0.1";
const env={...(existsSync(".env.local")?parseEnv(readFileSync(".env.local","utf8")):{}),...process.env};
const webEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  !/^(DATABASE_URL|POSTGRES_|TEST_DATABASE_|LLM_|EMBEDDING_|COZELOOP_|DLUT_QQ_|TYPESAFE_)/i.test(key)));
webEnv.DLUT_API_ORIGIN="http://127.0.0.1:8000";

const children=[];
let closing=false;
function stop(code) {
  if (closing) return;
  closing=true;
  server.close();
  server.closeAllConnections();
  for(const child of children) child.kill("SIGTERM");
  process.exitCode=code;
}

function launch(bin,args,cwd,env) {
  const child=spawn(bin,args,{cwd,env,stdio:"inherit",windowsHide:true});
  children.push(child);
  child.once("error",()=>stop(1));
  child.once("exit",code=>stop(code??1));
}

const valid=host=>/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host??"");
const server=createServer((req,res)=>{
  if(!valid(req.headers.host) || !req.url?.startsWith("/") || req.url.startsWith("//")) {
    res.writeHead(403).end();
    return;
  }
  const api=req.url.startsWith("/api/");
  const upstream=request({host,port:api?8000:3001,path:req.url,method:req.method,headers:req.headers},reply=>{
    res.writeHead(reply.statusCode,reply.headers);
    reply.on("error",()=>res.destroy());
    reply.pipe(res);
  });
  res.on("close",()=>upstream.destroy());
  upstream.on("error",()=>{
    if(res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(503,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    res.end(JSON.stringify({errcode:100008,errmsg:"服务暂不可用，请稍后重试。",data:null}));
  });
  req.pipe(upstream);
});
server.on("upgrade",(req,socket,head)=>{
  if(!valid(req.headers.host) || !req.url.startsWith("/_next/")) return socket.destroy();
  const upstream=connect(3001,host,()=>{
    upstream.write("GET "+req.url+" HTTP/1.1\r\n");
    for(let i=0;i<req.rawHeaders.length;i+=2) upstream.write(req.rawHeaders[i]+": "+req.rawHeaders[i+1]+"\r\n");
    upstream.write("\r\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  socket.on("error",()=>upstream.destroy());
  upstream.on("error",()=>socket.destroy());
});
process.on("SIGINT",()=>stop(0));
process.on("SIGTERM",()=>stop(0));
server.listen(3000,host,()=>{
  launch(python,["-m","uvicorn","app.main:app","--host",host,"--port","8000","--no-access-log","--no-proxy-headers"],"backend",env);
  launch(python,["-m","app.workers.runner"],"backend",env);
  launch(process.execPath,["node_modules/next/dist/bin/next",mode,"--hostname",host,"--port","3001"],"frontend",webEnv);
  console.log("工具箱同源入口 http://127.0.0.1:3000");
});
