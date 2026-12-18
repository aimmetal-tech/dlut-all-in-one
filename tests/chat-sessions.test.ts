import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { citationNumbers, remarkCitations } from "../frontend/src/lib/agent/markdown.ts";

test("Markdown 标题、列表与加粗中的引用可点，代码和链接中的方括号不作为引用",()=>{
  const text=["## 标题 [1]","- **报名** [2][3]","- `a[0]`","", "```js", "arr[9]", "```",
    "[手册 [7]](https://example.org/guide)"].join("\n");
  assert.deepEqual([...citationNumbers(text)],[1,2,3]);
  const root=fromMarkdown(text);
  remarkCitations()(root);
  assert.equal(JSON.stringify(root).match(/"hName":"button"/g)?.length,3);
  assert.match(JSON.stringify(root),/arr\[9\]/);
});
