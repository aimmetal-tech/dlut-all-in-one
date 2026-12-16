import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, parseEnvelope } from "../frontend/src/api/response.ts";
import { Code } from "../frontend/src/api/codes.ts";
import { readSchool } from "../frontend/src/lib/auth/account.ts";

test("业务失败即使返回 HTTP 200 也不能当成成功，错误响应不会误用数据", async () => {
  const body = { errcode: Code.FOLLOW_CHANGED, errmsg: "关注已变化", data: null };
  const result = await decode(Response.json(body));
  assert.equal(result.ok, false);
  assert.equal(result.errcode, Code.FOLLOW_CHANGED);
  assert.equal(result.status, 200);
  const serverError = await decode(Response.json({ errcode: 0, errmsg: "success", data: [] }, {status: 502}));
  assert.equal(serverError.ok,false);
  assert.throws(()=>parseEnvelope({errcode:"0",errmsg:"success",data:null}));
  assert.throws(()=>parseEnvelope({errcode:0,errmsg:"success"}));
  assert.throws(()=>parseEnvelope({error:"旧协议"}));
});

test("同为 HTTP 401，工具箱过期和必须重新登录都不触发校园只读恢复", async () => {
  for (const errcode of [Code.SITE_EXPIRED,Code.SCHOOL_EXPIRED,Code.SCHOOL_REQUIRED]) {
    let calls=0;
    const result=await readSchool(async ()=>{
      calls++;
      return Response.json({errcode,errmsg:"请登录",data:null},
        {status:401,headers:{"X-School-Recover":"fixture"}});
    },"/api/v1/campus/profile",new AbortController().signal);
    assert.equal(result.errcode,errcode);
    assert.equal(calls,1);
  }
});
