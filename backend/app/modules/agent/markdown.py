import re
from collections.abc import Iterator, Mapping

from markdown_it import MarkdownIt
from markdown_it.rules_inline import StateInline

MARKER = re.compile(r"\[([0-9]+)\]")


def _citation(state: StateInline, silent: bool) -> bool:
    if silent or state.linkLevel:
        return False
    match = MARKER.match(state.src, state.pos, state.posMax)
    if not match:
        return False
    element = state.push("notice_citation", "", 0)
    element.content = match[1]
    element.meta["start"] = match.start()
    element.meta["end"] = match.end()
    state.pos = match.end()
    return True


PARSER = MarkdownIt("commonmark")
PARSER.inline.ruler.after("link", "notice_citation", _citation)


def _numbers(value: str):
    for token in PARSER.parse(value):
        if token.type == "inline":
            for child in token.children or []:
                if child.type == "notice_citation":
                    yield token, child


def citation_numbers(value: str) -> set[int]:
    return {int(child.content) for _, child in _numbers(value)}


def _positions(value: str) -> Iterator[tuple[int, int, int]]:
    # Use the block source map to translate inline offsets back to the Markdown.
    # Containers strip their prefixes before inline parsing. The source retains them.
    lines = value.splitlines(keepends=True)
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(line))
    for token, child in _numbers(value):
        if token.map is None:
            continue
        offset = child.meta["start"]
        row = token.content.count("\n", 0, offset)
        start = token.content.rfind("\n", 0, offset) + 1
        inline = token.content.split("\n")[row]
        line = token.map[0] + row
        if line >= len(lines):
            continue
        column = lines[line].find(inline)
        if column < 0:
            continue
        begin = starts[line] + column + offset - start
        end = begin + child.meta["end"] - offset
        if value[begin:end] == "[" + child.content + "]":
            yield begin, end, int(child.content)


def remap_citations(value: str, mapping: Mapping[int, int]) -> str:
    parts: list[str] = []
    offset = 0
    for start, end, number in _positions(value):
        if mapped := mapping.get(number):
            parts.extend((value[offset:start], f"[{mapped}]"))
            offset = end
    return "".join([*parts, value[offset:]])
