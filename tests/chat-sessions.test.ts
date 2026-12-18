import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { citationNumbers, remarkCitationAnchors, remarkCitations } from "../frontend/src/lib/agent/markdown.ts";

test("Markdown 标题、列表与加粗中的引用可点，代码和链接中的方括号不作为引用",()=>{
  const text=["## 标题 [1]","- **报名** [2][3]","- `a[0]`","", "```js", "arr[9]", "```",
    "[手册 [7]](https://example.org/guide)"].join("\n");
  assert.deepEqual([...citationNumbers(text)],[1,2,3]);
  const root=fromMarkdown(text);
  remarkCitations()(root);
  assert.equal(JSON.stringify(root).match(/"hName":"button"/g)?.length,3);
  assert.match(JSON.stringify(root),/arr\[9\]/);
});

test("原生引用按 UTF-16 正文位置插入，编号文本及代码不触发旧引用解析", () => {
  const text = "📅 入场 [1]。下一项 `a[2]`。\n\n[手册](https://example.org/guide)";
  const root = fromMarkdown(text);
  const first = text.indexOf("下一项");
  remarkCitationAnchors([{offset:first, numbers:[3]}, {offset:text.length, numbers:[4]}], text)(root);
  const [paragraph, next] = root.children;
  assert.equal(paragraph.type, "paragraph");
  assert.equal(next.type, "paragraph");
  if (paragraph.type !== "paragraph" || next.type !== "paragraph") return;
  assert.deepEqual(paragraph.children.slice(0, 3).map(node => node.type), ["text", "strong", "text"]);
  assert.match(JSON.stringify(paragraph.children[0]), /📅 入场 \[1\]/);
  assert.equal(next.children[0].type, "link");
  assert.equal(next.children[1].type, "strong");
  assert.equal(JSON.stringify(root).match(/"hName":"button"/g)?.length, 2);
});

test("原生引用跨越 Markdown 实体和转义时仍贴在对应句子后", () => {
  const text = "A &amp; B。第二条 \\*文字。";
  const tree = fromMarkdown(text);
  remarkCitationAnchors([{offset:text.indexOf("第二"), numbers:[1]}, {offset:text.length, numbers:[2]}], text)(tree);
  const paragraph = tree.children[0];
  if (paragraph.type !== "paragraph") throw new Error("缺少正文");
  assert.deepEqual(paragraph.children.map(node => node.type === "text" ? node.value : node.type), [
    "A & B。", "strong", "第二条 *文字。", "strong",
  ]);
});

test("原生引用按去掉续行前缀后的引言和列表正文定位", () => {
  for (const prefix of ["> ", "- "]) {
    const text = prefix + "First fact.\n" + (prefix === "> " ? "> " : "  ") + "Second fact. Third follows.";
    const tree = fromMarkdown(text);
    remarkCitationAnchors([{offset:text.indexOf(" Third"), numbers:[1]}], text)(tree);
    assert.match(JSON.stringify(tree), /Second fact\."\},\{"type":"strong"/);
  }
});
