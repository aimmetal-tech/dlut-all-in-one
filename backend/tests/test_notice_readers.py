import asyncio

import cv2
import httpx
import pytest

from app.modules.notices.article import ArticleReader, article_text, parse_article
from app.modules.notices.feed import SOURCES, notice_ref
from app.modules.notices.group_codes import GroupReader, platform
from app.modules.notices.server import FeedError, FeedReader, parse_page


def campus_page(key, *, history=False):
    return f"""
    <div class="l_text-wrapper_3">
      <div class="l_text_21"><a href="/info/1389/{key}.htm">考试安排</a></div>
      <time class="l_text_22">2026年12月17日</time>
    </div>
    {'<a href="/tzgg/kfqxq/1.htm">下页</a>' if history else ""}
    """


ARTICLE = """
<h1 class="c_text_34">考试安排</h1><div class="c_text_35">2026-12-17</div>
<div id="vsb_content">
  <p>咨询群二维码：</p>
  <img src="../picture.png" alt="" onerror="bad()">
  <img src="https://example.invalid/remote.png">
  <table><tr><td colspan="2" style="text-align: right;">考场</td></tr></table>
  <script>bad()</script><a href="javascript:bad()">保留文字</a>
</div>
<a href="/system/_content/download.jsp?wbfileid=one&amp;urltype=news.DownloadAttachUrl">考试说明.pdf</a>
<a href="https://example.invalid/system/_content/download.jsp?wbfileid=two&amp;urltype=news.DownloadAttachUrl">不要归档</a>
"""


def test_software_dates_and_list_integrity():
    source = "ss-grad"
    page = """<section><div class="item"><a href="/info/1321/122.htm">
        <h2>研究生安排</h2><span class="date">2026-12<span>04</span></span>
    </a></div></section>"""
    results = parse_page(page, source, SOURCES[source].url).notices
    assert [(item["title"], item["date"]) for item in results] == [("研究生安排", "2026-12-04")]
    with pytest.raises(FeedError):
        parse_page(page.replace("/info/1321/", "/info/1261/"), source, SOURCES[source].url)
    with pytest.raises(FeedError):
        parse_page(page.replace("<span>04", "<span>34"), source, SOURCES[source].url)


async def test_frontpage_shares_requests_and_invalidates_cached_history():
    requests = []
    key, broken = 1, False

    async def handler(request):
        requests.append(request.url.path)
        await asyncio.sleep(0)
        if request.url.path.endswith("/1.htm"):
            return httpx.Response(502) if broken else httpx.Response(200, text=campus_page(3))
        return httpx.Response(200, text=campus_page(key, history=True))

    reader = FeedReader(httpx.MockTransport(handler))
    url = SOURCES["campus"].url
    try:
        one, two = await asyncio.gather(reader._archive("campus"), reader._archive("campus"))
        assert one == two
        assert len(requests) == 2
        reader.cache[url].expires = 0
        key, broken = 2, True
        result = await reader._archive("campus")
        assert len(requests) == 4
        assert result["status"] == "stale"
        assert [item["url"].rsplit("/", 1)[-1] for item in result["notices"]] == ["2.htm", "3.htm"]
    finally:
        await reader.close()


async def test_article_cache_sanitizes_and_resolves_same_origin_files():
    ref = notice_ref("campus", "12")
    assert ref is not None
    article = parse_article(ARTICLE, ref)
    assert "bad()" not in str(article)
    assert "example.invalid" not in str(article)
    assert article["attachments"][0]["id"] == "one" and len(article["attachments"]) == 1
    assert "colSpan" in str(article) and "right" in str(article)
    assert "考场" in article_text(article)
    reader = ArticleReader(httpx.MockTransport(lambda _: httpx.Response(200, text=ARTICLE)))
    try:
        first, second = await asyncio.gather(reader.get(ref), reader.get(ref))
        assert first is second and first == article
    finally:
        await reader.close()


async def test_group_code_extracts_only_approved_invitation_without_visiting_it():
    ref = notice_ref("campus", "12")
    assert ref is not None
    article = parse_article(ARTICLE, ref)
    raw = cv2.QRCodeEncoder_create().encode("https://qm.qq.com/q/mock-invite")
    raw = cv2.resize(raw, dsize=None, fx=5, fy=5, interpolation=cv2.INTER_NEAREST)
    encoded, png = cv2.imencode(".png", raw)
    assert encoded
    visited = []

    def fetch(request):
        visited.append(str(request.url))
        return httpx.Response(200, content=png.tobytes(), headers={"content-type": "image/png"})

    reader = GroupReader(httpx.MockTransport(fetch))
    try:
        results, duplicate = await asyncio.gather(reader.get(article), reader.get(article))
        assert (
            results
            == duplicate
            == [{"src": ref.url.rsplit("/", 2)[0] + "/picture.png", "label": "QQ · 咨询群二维码"}]
        )
        assert visited == [results[0]["src"]]
        assert platform("https://qm.qq.com.example.invalid/q/mock-invite") is None
        assert (
            platform("https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=fixture")
            == "飞书"
        )
    finally:
        await reader.close()
