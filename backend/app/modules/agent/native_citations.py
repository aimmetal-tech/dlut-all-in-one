from dataclasses import dataclass


@dataclass(frozen=True)
class Document:
    number: int
    title: str
    text: str

    def block(self) -> dict:
        return {
            "type": "document",
            "title": self.title,
            "source": {"type": "text", "media_type": "text/plain", "data": self.text},
            "citations": {"enabled": True},
        }


def utf16_length(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


def native_anchors(answer: str, blocks: list[dict], documents: list[Document]):
    text_blocks = [block for block in blocks if block["type"] == "text"]
    raw = "".join(block["text"] for block in text_blocks)
    start = raw.find(answer)
    end = start + len(answer)
    offset = 0
    anchors: dict[int, set[int]] = {}
    invalid = False
    for block in text_blocks:
        beginning = offset
        offset += len(block["text"])
        if start < 0 or offset <= start or beginning >= end:
            continue
        for citation in block.get("citations", []):
            if not isinstance(citation, dict) or citation.get("type") != "char_location":
                invalid = True
                continue
            index = citation.get("document_index")
            left, right = citation.get("start_char_index"), citation.get("end_char_index")
            if type(index) is not int or not 0 <= index < len(documents):
                invalid = True
                continue
            document = documents[index]
            if (
                type(left) is not int
                or type(right) is not int
                or not 0 <= left < right <= len(document.text)
                or document.text[left:right] != citation.get("cited_text")
                or not document.text[left:right].strip()
            ):
                invalid = True
                continue
            answer_offset = utf16_length(raw[start : min(offset, end)].rstrip())
            if answer_offset:
                anchors.setdefault(answer_offset, set()).add(document.number)
    numbers = {number for refs in anchors.values() for number in refs}
    return (
        numbers,
        [{"offset": offset, "numbers": sorted(refs)} for offset, refs in anchors.items()],
        invalid,
    )
