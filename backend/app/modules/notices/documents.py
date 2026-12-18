"""Extract bounded passages from public document originals."""

import asyncio
import json
import re
import struct
import sys
from collections.abc import Iterable
from itertools import pairwise
from pathlib import Path
from zipfile import ZipFile

from .vectors import Passage

MAX_BYTES = 32 * 1024 * 1024
MAX_PAGES = 500
MAX_CELLS = 200_000
MAX_TEXT = 8_000_000
SUPPORTED = {".pdf", ".doc", ".docx", ".xls", ".xlsx"}
PUBLIC = re.compile(
    r"制度|规定|规则|办法|细则|手册|指南|流程|说明|章程|操作|要求|安排|排考|时间表|日程|课表"
)
RESTRICTED = re.compile(
    r"名单|名册|成绩单|排名|公示|考生信息|考生表|答辩分组|个人|通讯录|报名表|申请表|登记表|统计表|汇总表|复试结果"
)
PERSONAL = re.compile(
    r"姓名|学号|身份证|准考证号|手机号码|联系方式|考生编号|学生名单|分数排名|考生成绩|"
    r"(?<![0-9])1[3-9][0-9]{9}(?![0-9])|(?<![0-9])(?:19|20)[0-9]{6,}(?![0-9])|[\w.+-]+@[\w.-]+"
)


class DocumentError(Exception):
    pass


def public_document(title: str, name: str):
    description = title + " " + name
    return (
        Path(name).suffix.lower() in SUPPORTED
        and PUBLIC.search(description)
        and not RESTRICTED.search(description)
    )


def _rows(rows: Iterable, allowance: list[int]):
    lines = []
    size = 0
    for row in rows:
        allowance[0] -= len(row) or 1
        if allowance[0] < 0:
            raise DocumentError("表格超出解析上限")
        line = "\t".join("" if cell is None else str(cell) for cell in row).rstrip()
        size += len(line) + 1
        if size > MAX_TEXT:
            raise DocumentError("文本超出解析上限")
        lines.append(line)
    return "\n".join(lines)


def _zip_limit(path: Path):
    with ZipFile(path) as package:
        members = package.infolist()
        if len(members) > 5000 or sum(member.file_size for member in members) > 4 * MAX_BYTES:
            raise DocumentError("文件解包超出上限")


def _pdf(path: Path):
    from pypdf import PdfReader

    with path.open("rb") as source:
        pdf = PdfReader(source)
        if pdf.is_encrypted or len(pdf.pages) > MAX_PAGES:
            raise DocumentError("PDF 受限或超过页数上限")
        for page, data in enumerate(pdf.pages, 1):
            yield f"第 {page} 页", data.extract_text() or ""


def _docx(path: Path):
    from docx import Document
    from docx.table import Table

    _zip_limit(path)
    limit = [MAX_CELLS]

    def rows(container, depth=0):
        if depth > 32:
            raise DocumentError("文档表格嵌套过深")
        for block in container.iter_inner_content():
            if isinstance(block, Table):
                for row in block.rows:
                    yield tuple(
                        " ".join(part for line in rows(cell, depth + 1) for part in line)
                        for cell in row.cells
                    )
            else:
                yield (block.text,)

    yield "正文", _rows(rows(Document(str(path))), limit)


def _xlsx(path: Path):
    from openpyxl import load_workbook  # type: ignore[import-untyped]

    _zip_limit(path)
    allowance = [MAX_CELLS]
    with path.open("rb") as source:
        book = load_workbook(source, read_only=True, data_only=True, keep_links=False)
        try:
            for sheet in book.worksheets:
                if sheet.max_column and sheet.max_column > MAX_CELLS:
                    raise DocumentError("表格超出解析上限")
                yield "工作表 " + sheet.title, _rows(sheet.iter_rows(values_only=True), allowance)
        finally:
            book.close()


def _xls(path: Path):
    import xlrd  # type: ignore[import-untyped]

    allowance = [MAX_CELLS]
    book = xlrd.open_workbook(str(path), on_demand=True)
    try:
        for i in range(book.nsheets):
            sheet = book.sheet_by_index(i)
            yield (
                "工作表 " + sheet.name,
                _rows((sheet.row_values(index) for index in range(sheet.nrows)), allowance),
            )
            book.unload_sheet(i)
    finally:
        book.release_resources()


def _doc(path: Path):
    import olefile  # type: ignore[import-untyped]

    # MS-DOC §2.4.1 locates text through the CLX piece table, including the alternate table stream.
    with olefile.OleFileIO(path) as ole:
        with ole.openstream("WordDocument") as stream:
            document = stream.read()
        if len(document) < 154 or struct.unpack_from("<H", document)[0] != 0xA5EC:
            raise DocumentError("Word 二进制格式不受支持")
        flags = struct.unpack_from("<H", document, 10)[0]
        if flags & 0x8100:
            raise DocumentError("Word 文档受限")
        short_count = struct.unpack_from("<H", document, 32)[0]
        long_offset = 34 + short_count * 2
        long_count = struct.unpack_from("<H", document, long_offset)[0]
        offsets = long_offset + 2 + long_count * 4
        count = struct.unpack_from("<H", document, offsets)[0]
        if count <= 33:
            raise DocumentError("Word 文档缺少文本索引")
        start, length = struct.unpack_from("<II", document, offsets + 2 + 33 * 8)
        with ole.openstream("1Table" if flags & 0x0200 else "0Table") as table:
            table.seek(start)
            clx = table.read(length)
    offset = 0
    while offset < len(clx) and clx[offset] == 1:
        offset += 3 + struct.unpack_from("<H", clx, offset + 1)[0]
    if offset + 5 > len(clx) or clx[offset] != 2:
        raise DocumentError("Word 文档缺少文本片段")
    size = struct.unpack_from("<I", clx, offset + 1)[0]
    piece_data = clx[offset + 5 : offset + 5 + size]
    if len(piece_data) != size or size < 16 or (size - 4) % 12:
        raise DocumentError("Word 文档文本片段无效")
    pieces = (size - 4) // 12
    positions = struct.unpack_from(f"<{pieces + 1}I", piece_data)
    if positions[0] != 0 or positions[-1] > MAX_TEXT:
        raise DocumentError("Word 文档字符范围无效")
    values = []
    for i, (first, last) in enumerate(pairwise(positions)):
        if last < first:
            raise DocumentError("Word 文档字符范围无效")
        offset = struct.unpack_from("<I", piece_data, (pieces + 1) * 4 + i * 8 + 2)[0]
        compressed = bool(offset & 0x40000000)
        offset &= 0x3FFFFFFF
        width = 1 if compressed else 2
        start = offset // 2 if compressed else offset
        end = start + width * (last - first)
        if end > len(document):
            raise DocumentError("Word 文档文本越界")
        # Leave compressed text with ambiguous non-ASCII legacy encoding archived.
        values.append(document[start:end].decode("ascii" if compressed else "utf-16-le"))
    yield "正文", re.sub(r"[\x00-\x08\x0e-\x1f]", " ", "".join(values).replace("\r", "\n"))


def _passages(name: str, parts: list[tuple[str, str]]):
    pieces = []

    def flush(body, label, start):
        if body.strip():
            pieces.append(Passage(body.strip(), f"{name} · {label} · 第 {start} 行起"))

    for label, value in parts:
        current = ""
        start = 1
        for n, line in enumerate(value.replace("\0", "").splitlines(), 1):
            if len(current) + len(line) > 600:
                flush(current, label, start)
                current = ""
            if not current:
                start = n
            for i in range(0, len(line), 600):
                if i:
                    flush(current, label, start)
                    start, current = n, ""
                current += line[i : i + 600] + "\n"
        flush(current, label, start)
    return pieces


def extract_public(name: str, path: Path):
    reader = {".pdf": _pdf, ".doc": _doc, ".docx": _docx, ".xls": _xls, ".xlsx": _xlsx}.get(
        Path(name).suffix.lower()
    )
    if reader is None or path.stat().st_size > MAX_BYTES:
        raise DocumentError("不支持的文档格式或大小")
    parts: list[tuple[str, str]] = []
    total = 0
    for label, body in reader(path):
        total += len(body)
        if total > MAX_TEXT or len(parts) == MAX_PAGES:
            raise DocumentError("文档超出解析上限")
        parts.append((label, body))
    if PERSONAL.search(name) or any(PERSONAL.search(label + "\n" + body) for label, body in parts):
        return []
    return _passages(name, parts)


async def parse_isolated(name: str, path: Path):
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        __name__,
        str(path),
        name,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(30):
            output, _ = await process.communicate()
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0:
        raise DocumentError("文件无法解析")
    return [Passage(value["body"], value["location"]) for value in json.loads(output)]


if __name__ == "__main__":
    try:
        path, name = sys.argv[1:]
        result = [
            {"body": item.body, "location": item.location} for item in extract_public(name, Path(path))
        ]
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode())
    except Exception:  # noqa: BLE001 - never emit parser errors or original data to stderr
        raise SystemExit(1) from None
