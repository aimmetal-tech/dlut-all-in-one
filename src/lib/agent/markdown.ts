import { fromMarkdown } from "mdast-util-from-markdown";
import type { Parent, Root, RootContent, Text } from "mdast";

// 服务端引用校验与网页渲染只认正文中的编号，代码和链接保留原意。
function citations(parent: Parent, visit?: (node: Text) => void) {
  const children: RootContent[] = [];
  for (const node of parent.children) {
    if (node.type !== "text") {
      if ("children" in node && node.type !== "link" && node.type !== "linkReference") citations(node, visit);
      children.push(node);
      continue;
    }
    if (visit) {
      visit(node);
      continue;
    }
    let offset = 0;
    for (const match of node.value.matchAll(/\[(\d+)\]/g)) {
      if (match.index > offset) children.push({ type: "text", value: node.value.slice(offset, match.index) });
      children.push({ type: "strong", data: { hName: "button" }, children: [{ type: "text", value: match[1] }] });
      offset = match.index + match[0].length;
    }
    if (!offset) children.push(node);
    else if (offset < node.value.length) children.push({ type: "text", value: node.value.slice(offset) });
  }
  if (!visit) parent.children = children;
}

export function remarkCitations() {
  return (tree: Root) => citations(tree);
}

export function citationNumbers(text: string) {
  const numbers = new Set<number>();
  citations(fromMarkdown(text), node => {
    for (const match of node.value.matchAll(/\[(\d+)\]/g)) numbers.add(Number(match[1]));
  });
  return numbers;
}

export function remapCitations(text: string, mapping: Map<number, number>, plain: boolean) {
  const remap = (value: string) => value.replace(/\[(\d+)\]/g, (label, n) => {
    const number = mapping.get(Number(n));
    return number === undefined ? label : `[${number}]`;
  });
  if (plain) return remap(text);
  // 按原文偏移替换，保留 Markdown 自身的格式和转义。
  let result = "", offset = 0;
  citations(fromMarkdown(text), node => {
    const { start, end } = node.position!;
    result += text.slice(offset, start.offset) + remap(text.slice(start.offset, end.offset));
    offset = end.offset!;
  });
  return result + text.slice(offset);
}
