from pathlib import Path

import httpx
import pytest
from docx import Document
from openpyxl import Workbook
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from app.modules.notices.captcha import recognize_captcha
from app.modules.notices.documents import DocumentError, extract_public, parse_isolated, public_document
from app.modules.notices.download import AttachmentDownload, AttachmentError, checked_stream
from app.modules.notices.feed import notice_ref

FIXTURES = Path(__file__).parent / "fixtures"
IMAGE = (FIXTURES / "attachment-captcha.png").read_bytes()
HTML = '<meta charset=utf-8><title>附件下载</title><input name="codeValue">'
ATTACHMENT = "/system/_content/download.jsp"
REF = notice_ref("campus", "1")
assert REF is not None
FILE = {
    "id": "fixture",
    "name": "考试说明.pdf",
    "url": (
        "https://jxyxbzzx.dlut.edu.cn" + ATTACHMENT + "?wbfileid=fixture&urltype=news.DownloadAttachUrl"
    ),
}


async def test_download_reuses_cookies_and_replaces_failed_picture():
    assert recognize_captcha(IMAGE) == "6102"
    attempts = []

    def handler(request):
        assert request.headers["referer"] == REF.url
        if request.url.path.endswith("createimage.jsp"):
            assert request.headers["cookie"] == "fixture=cookie"
            return httpx.Response(200, content=IMAGE, headers={"content-type": "image/png"})
        value = request.url.params.get("codeValue")
        if value:
            attempts.append(value)
            assert request.headers["cookie"] == "fixture=cookie"
            if len(attempts) == 2:
                return httpx.Response(200, content=b"%PDF-1.7 fixture")
        return httpx.Response(
            200,
            text=HTML,
            headers={
                "content-type": "text/html; charset=utf-8",
                "set-cookie": "fixture=cookie; Path=/",
            },
        )

    client = AttachmentDownload(httpx.MockTransport(handler))
    async with client.open(FILE, REF.source, REF.url) as response:
        assert response is not None
        assert b"".join([part async for part in checked_stream(response)]) == b"%PDF-1.7 fixture"
    assert attempts == ["6102", "6102"]


async def test_download_rejects_cross_origin_and_disguised_html():
    requested = []

    def handler(request):
        requested.append(request.url)
        return httpx.Response(200, content=b"<!doctype html><html>blocked</html>")

    client = AttachmentDownload(httpx.MockTransport(handler))
    async with client.open(FILE, REF.source, REF.url) as response:
        assert response is not None
        with pytest.raises(AttachmentError):
            await anext(checked_stream(response))
    with pytest.raises(AttachmentError):
        async with client.open(
            {**FILE, "url": "https://example.invalid" + ATTACHMENT}, REF.source, REF.url
        ):
            pytest.fail("cross-origin request")
    assert len(requested) == 1


def test_document_parsers_preserve_page_sheet_order_and_filter_personal_data(tmp_path):
    path = tmp_path / "public.original"
    writer = PdfWriter()
    page = writer.add_blank_page(width=100, height=100)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        }
    )
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 10 20 Td (Public exam schedule) Tj ET")
    page[NameObject("/Contents")] = stream
    writer.write(path)
    pdf = extract_public("考试安排.pdf", path)
    assert pdf[0].body == "Public exam schedule" and "第 1 页" in pdf[0].location

    doc = Document()
    doc.add_paragraph("考试须知")
    table = doc.add_table(rows=1, cols=2)
    table.cell(0, 0).text = "教室"
    table.cell(0, 1).text = "101"
    doc.add_paragraph("请提前到场")
    doc.save(path)
    assert extract_public("考试说明.docx", path)[0].body.splitlines() == [
        "考试须知",
        "教室\t101",
        "请提前到场",
    ]

    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = "考试安排"
    sheet.append(["日期", "考场"])
    book.save(path)
    excel = extract_public("考试安排.xlsx", path)
    assert excel[0].body == "日期\t考场" and "工作表 考试安排" in excel[0].location
    sheet.append(["学号", "2024123456"])
    book.save(path)
    assert extract_public("考试安排.xlsx", path) == []
    assert "时间见通知" in extract_public("考试安排.xls", FIXTURES / "attachment-schedule.xls")[0].body
    assert not public_document("考试安排", "考生名单.xlsx")


async def test_document_subprocess_accepts_public_sheet_and_rejects_unsupported_doc():
    result = await parse_isolated("考试安排.xls", FIXTURES / "attachment-schedule.xls")
    assert "时间见通知" in result[0].body
    with pytest.raises(DocumentError):
        await parse_isolated("考试安排.doc", FIXTURES / "attachment-schedule.xls")
