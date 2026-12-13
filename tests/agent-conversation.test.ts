import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SavedTurn } from "../src/lib/agent/chat.ts";
import { ConversationStore } from "../src/lib/agent/conversation.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "dlut-conversations-"));
  const stores = new Set<ConversationStore>();
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(dir, { recursive: true, force: true });
  });
  function open() {
    const store = new ConversationStore(dir);
    stores.add(store);
    return store;
  }
  function close(store: ConversationStore) {
    store.close();
    stores.delete(store);
  }
  return { open, close };
}

const exam: SavedTurn = {
  question: "第16周考试安排？", answer: "见附件 [2]。", warning: "部分通知尚未收录。",
  sources: [{
    number: 2, title: "第16周考试安排", date: "2026-12-09", href: "/notices/campus/9923",
    snippet: "考试见附件。", files: [{ name: "16周.xlsx", href: "/api/notices/campus/9923?file=demo" }],
  }],
};

test("重开数据库仍能恢复全部问答、引用、附件及提示，不混入其他工具箱用户", async t => {
  const { open, close } = await fixture(t);
  const first = open();
  assert.deepEqual(first.read("a"), { revision: 0, turns: [] });
  assert.deepEqual(first.context("a", 0, false), []);
  assert.equal(first.save("a", 0, exam, false), 1);
  assert.equal(first.save("b", 0, { question: "选课", answer: "预选", sources: [] }, false), 1);
  close(first);
  const other = open();
  assert.deepEqual(other.read("a"), { revision: 1, turns: [exam] });
  assert.deepEqual(other.context("a", 1, false), [
    { question: exam.question, references: [{ number: 2, title: "第16周考试安排", date: "2026-12-09",
      files: ["16周.xlsx"], key: "campus/9923" }] },
  ]);
  assert.deepEqual(other.context("b", 1, false), [{ question: "选课", references: [] }]);
  assert.equal(other.reset("b", 1), 2);
  assert.deepEqual(other.read("a").turns, [exam]);
});

test("完整记录与六轮提问窗口分离，重答先排除末轮，不透传历史答案", async t => {
  const db = (await fixture(t)).open();
  const turns = Array.from({ length: 8 }, (_, i) => ({
    question: String(i), answer: i === 7 ? "答".repeat(8001) : "答", sources: [],
  }));
  turns.forEach((turn, i) => assert.equal(db.save("a", i, turn, false), i + 1));
  assert.deepEqual(db.read("a"), { revision: 8, turns });
  const history = db.context("a", 8, false)!;
  assert.deepEqual(history.map(t => t.question), ["2", "3", "4", "5", "6", "7"]);
  assert.equal("answer" in history.at(-1)!, false);
  assert.deepEqual(db.context("a", 8, true)?.map(t => t.question), ["1", "2", "3", "4", "5", "6"]);
  assert.equal(db.save("a", 8, exam, true), null);
  const replacement = { ...turns[7], answer: "新回答" };
  assert.equal(db.save("a", 8, replacement, true), 9);
  assert.deepEqual(db.read("a"), { revision: 9, turns: [...turns.slice(0, -1), replacement] });
});

test("跨连接冲突不覆盖已提交轮次，清空后迟到的旧回答无法复活", async t => {
  const { open } = await fixture(t);
  const first = open(), second = open();
  assert.equal(first.context("a", 0, true), null);
  assert.equal(first.save("a", 0, exam, true), null);
  assert.equal(second.save("a", 0, exam, false), 1);
  assert.equal(first.save("a", 0, exam, false), null);
  assert.equal(first.reset("a", 0), null);
  assert.equal(first.context("a", 0, false), null);
  assert.deepEqual(first.context("a", 1, true), []);
  assert.equal(second.reset("a", 1), 2);
  assert.equal(first.save("a", 1, exam, true), null);
  assert.equal(first.save("a", 1, exam, false), null);
  assert.equal(first.save("a", 0, exam, false), null);
  assert.deepEqual(first.read("a"), { revision: 2, turns: [] });
  assert.equal(first.context("a", 2, true), null);
  assert.equal(first.save("a", 2, exam, false), 3);
  assert.deepEqual(second.read("a"), { revision: 3, turns: [exam] });
  assert.equal(first.reset("b", 0), 1);
  assert.equal(second.save("b", 0, exam, false), null);
  assert.deepEqual(second.read("b"), { revision: 1, turns: [] });
});
