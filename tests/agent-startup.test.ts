import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isSoftware, sourceIds, sources } from "../src/lib/notices/feed.ts";

test("跳过启动钩子时，直接提问也会补启动一次同步，等正文可检索后再问模型", async t => {
  const directory = await mkdtemp(join(tmpdir(), "agent-cold-"));
  t.mock.property(process, "env", {
    ...process.env, LOCALAPPDATA: directory, LLM_API_KEY: "fixture", LLM_BASE_URL: "https://model.invalid",
    EMBEDDING_API_KEY: "",
  });
  let pages = 0, articles = 0, requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.ok(!url.startsWith("https://api.siliconflow.cn/"));
    if (url.startsWith("https://model.invalid/")) {
      requests++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tools, undefined);
      const { sources } = JSON.parse(body.messages[0].content[0].text);
      const article = sources.find((s: { source: string }) => s.source === "courses");
      assert.match(article.text, /次日释放容量/);
      return Response.json({ content: [{ type: "text", text: `次日释放。[${article.number}]` }], stop_reason: "end_turn" });
    }
    if (url.includes("/info/")) {
      articles++;
      await new Promise(resolve => setImmediate(resolve));
      if (url.startsWith("https://ss.dlut.edu.cn/")) {
        return new Response('<form><div class="header"><h2>实践项目</h2><div>2026-06-12</div></div>' +
          '<div class="v_news_content">竞赛报名</div></form>');
      }
      return new Response('<h1 class="c_text_34">选课</h1><time class="c_text_35">2026-07-13</time>' +
        '<div id="vsb_content">退课后于次日释放容量</div>');
    }
    pages++;
    const source = sourceIds.find(id => sources[id].url === url)!;
    if (isSoftware(source)) {
      return new Response(`<section><div class="item"><a href="/info/${sources[source].section}/100.htm">
        <div class="date">2026-06<span>12</span></div><h2>实践项目</h2></a></div></section>`);
    }
    const path = url.includes("xkgl") ? "1156/8943" : "1389/8953";
    return new Response(`<div class="l_text-wrapper_3"><span class="l_text_21"><a href="/info/${path}.htm">选课</a></span>
      <span class="l_text_22">2026年7月13日</span></div>`);
  });
  // 首次导入时让数据目录和通知读取器都绑定到本测试。
  const { handleChat } = await import("../src/lib/agent/http.ts");
  const { siteStore } = await import("../src/lib/site/store.ts");
  const { noticeIndex } = await import("../src/lib/notices/index.ts");
  const { siteCookie } = await import("../src/lib/site/http.ts");
  const { conversationStore } = await import("../src/lib/agent/conversation.ts");
  const { startNoticeSync } = await import("../src/lib/notices/sync.ts");
  const store = siteStore();
  t.after(async () => {
    store.close();
    conversationStore().close();
    (await import("../src/lib/agent/proactive/store.ts")).pushStore().db.close();
    await (await import("../src/lib/agent/worker-client.ts")).searchWorker().close();
    noticeIndex().close();
    await rm(directory, { recursive: true, force: true });
  });
  const token = await store.register("student", "fixture-password", store.issue(null));
  const host = "127.0.0.1:3000", origin = "http://" + host;
  const res = await handleChat(new Request(origin + "/api/agent/chat", {
    method: "POST", headers: { host, origin, "content-type": "application/json", cookie: siteCookie(host) + "=" + token },
    body: JSON.stringify({ question: "退课会马上释放容量吗？", revision: 0 }),
  }));
  const body = await res.text();
  assert.match(body, /次日释放/);
  assert.match(body, /\/notices\/courses\/8943/);
  assert.equal(requests, 1);
  startNoticeSync();
  assert.equal(pages, 8);
  assert.equal(articles, 8);
  assert.deepEqual(noticeIndex().status(), { partial: false, stale: false });
  assert.equal(noticeIndex().search({ terms: ["竞赛报名"], source: "software" }).length, 6);
});
