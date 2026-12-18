import { fromMarkdown } from "mdast-util-from-markdown";
import type { Parent, Root, RootContent, Text } from "mdast";
import type { CitationAnchor } from "./chat";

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

function decodedPrefixLength(source: string, offset: number) {
  let result = offset;
  for (const token of source.matchAll(/\\[!-/:-@[-\x60{-~]|&(?:#\d+|#x[\da-f]+|[a-z][a-z0-9]*);/gi)) {
    if (token.index >= offset) break;
    if (token.index + token[0].length > offset) return result - (offset - token.index);
    const node = fromMarkdown(token[0]).children[0];
    if (node?.type === "paragraph" && node.children[0]?.type === "text") {
      result += node.children[0].value.length - token[0].length;
    }
  }
  return result;
}

function textOffset(source: string, offset: number, value: string) {
  let result = decodedPrefixLength(source, offset);
  const raw = source.split("\n"), rendered = value.split("\n");
  let start = raw[0].length + 1;
  for (let line = 1; line < raw.length && start < offset; line++) {
    const current = raw[line];
    const difference = decodedPrefixLength(current, current.length) - (rendered[line]?.length ?? 0);
    const continuation = current.match(/^(?:[ \t]*>[ \t]?)*[ \t]*/)?.[0].length ?? 0;
    if (difference > 0 && difference <= continuation) result -= Math.min(difference, offset - start);
    start += current.length + 1;
  }
  return result;
}

export function remarkCitationAnchors(anchors: CitationAnchor[], markdown: string) {
  return (tree: Root) => {
    const sites: { parent: Parent; index: number; node: RootContent; start: number; end: number;
      inserts: { at: number; numbers: number[] }[] }[] = [];
    function visit(parent: Parent) {
      parent.children.forEach((node, index) => {
        const start = node.position?.start.offset, end = node.position?.end.offset;
        if (node.type === "text" || node.type === "link" || node.type === "linkReference" || node.type === "inlineCode") {
          if (start !== undefined && end !== undefined) sites.push({ parent, index, node, start, end, inserts: [] });
        } else if ("children" in node) visit(node);
      });
    }
    visit(tree);
    for (const { offset, numbers } of anchors) {
      if (!Number.isInteger(offset) || offset < 0 || offset > markdown.length) continue;
      const site = sites.find(item => item.start <= offset && item.end >= offset)
        ?? sites.findLast(item => item.end <= offset) ?? sites[0];
      if (!site) continue;
      const at = site.node.type === "text"
        ? Math.max(0, Math.min(textOffset(markdown.slice(site.start, site.end), offset - site.start, site.node.value), site.node.value.length))
        : site.end - site.start;
      site.inserts.push({ at, numbers });
    }
    for (const site of sites.reverse()) {
      if (!site.inserts.length) continue;
      const button = (number: number): RootContent => ({
        type: "strong", data: { hName: "button" }, children: [{ type: "text", value: String(number) }],
      });
      if (site.node.type !== "text") {
        site.parent.children.splice(site.index + 1, 0, ...site.inserts.flatMap(item => item.numbers.map(button)));
        continue;
      }
      let previous = 0;
      const children: RootContent[] = [];
      for (const { at, numbers } of site.inserts.sort((left, right) => left.at - right.at)) {
        if (at > previous) children.push({ type: "text", value: site.node.value.slice(previous, at) });
        children.push(...numbers.map(button));
        previous = at;
      }
      if (previous < site.node.value.length) children.push({ type: "text", value: site.node.value.slice(previous) });
      site.parent.children.splice(site.index, 1, ...children);
    }
  };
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
