from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.agent.calendar import academic_calendar, relative_week
from app.modules.agent.harness import build_harness
from app.modules.agent.markdown import citation_numbers, remap_citations
from app.modules.agent.native_citations import Document, native_anchors
from app.modules.agent.runtime import Session, ToolError
from app.modules.agent.runtime.types import Checkpoint
from app.modules.agent.semantic import HybridSearch, article_filter
from app.modules.agent.tools import ChatTurn
from app.modules.notices.bm25 import Query


def test_calendar_and_followup_scope():
    now = datetime(2026, 12, 13, 16, tzinfo=UTC)
    calendar = academic_calendar(now)
    assert relative_week("本周通知", now).number == 16
    assert relative_week("上周和下周", now) is None
    assert relative_week("下周", datetime(2027, 1, 8, tzinfo=UTC)).number is None
    reference = {"number": 2, "title": "2026年秋季辅修选课", "key": "courses/77", "files": []}
    history = [{"question": "本学期辅修选课怎么报名？", "references": [reference]}]
    harness = build_harness("第二条的截止时间呢", history, calendar, now)
    assert harness.reference == reference
    assert harness.scope and not harness.scope.strict
    assert "辅修选课" in harness.query(["报名"], [])
    assert harness.data["intent"] == "查询截止时间"
    explicit = build_harness("2027年开发区校区夏季小学期选课", history, calendar, now)
    assert explicit.scope and explicit.scope.strict
    assert explicit.scope.matches("2026-2027学年第三学期选课")
    assert not explicit.scope.matches("2026-2027学年第二学期选课")


def test_article_filters_activity_date_and_identifier_boundaries():
    now = datetime(2026, 12, 20, 16, tzinfo=UTC)
    harness = build_harness("下周的本科考试安排 CS101", [], academic_calendar(now), now)
    assert harness.weekly_exam
    accept = article_filter([["CS101"]], "本科生", harness.weekly_exam)
    article = {"title": "本科考试安排", "date": "2026-12-01"}
    activity = "考试日期为1月1日"
    assert accept(article, "本科考试安排 cs101 " + activity, "本科考试安排 cs101 " + activity)
    assert not accept(article, "本科考试安排 cs1010 " + activity, "本科考试安排 cs1010 " + activity)
    assert not accept(article, "准考证12月30日考试日期为1月10日 cs101", "考试日期为1月10日 cs101")


def test_remapping_preserves_markdown_and_skips_links_and_code():
    markdown = """# 概览 [1]

> **[2]** 和 `[3]`
> [课表 [4]](https://example.invalid)

[7]: https://example.invalid

引用式链接 [7]

```
[5]
```"""
    assert citation_numbers(markdown) == {1, 2}
    assert remap_citations(markdown, {1: 6, 2: 8, 4: 1, 7: 2}) == markdown.replace("[1]", "[6]").replace(
        "[2]", "[8]"
    )


async def test_empty_notice_index_waits_once_even_after_resuming():
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db=object())))
    session = Session("user", "default", 0)
    question = "查一下通知"
    turn = ChatTurn(request, session, question, [], False)
    wait = turn.index.wait_for_content = AsyncMock(return_value=False)
    for _ in range(2):
        with pytest.raises(ToolError, match="暂无可用内容"):
            await turn.search({"terms": ["考试"]}, True)
    wait.assert_awaited_once()

    checkpoint = Checkpoint(session.user_id, session.conversation_id, 0, question, False, [])
    turn.save_state(checkpoint)
    resumed = ChatTurn(request, session, question, [], False, checkpoint)
    resumed.index.wait_for_content = AsyncMock()
    with pytest.raises(ToolError, match="暂无可用内容"):
        await resumed.read({"keys": ["campus/1"]}, True)
    resumed.index.wait_for_content.assert_not_awaited()


async def test_repair_prioritizes_the_refined_search_after_resuming():
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db=object())))
    session = Session("user", "default", 0)
    question = "四级几点停止入场？"
    turn = ChatTurn(request, session, question, [], False)
    broad = [{"key": f"campus/{key}", "title": "考试安排"} for key in (1, 2, 3)]
    exact = {"key": "campus/9893", "title": "四级入场时间"}
    turn.retrieval.hybrid.search = AsyncMock(side_effect=[broad, [exact, broad[0]]])
    await turn.retrieval.lookup(["考试"], None, None, None)
    await turn.retrieval.lookup(["四级入场"], None, None, None)
    checkpoint = Checkpoint(session.user_id, session.conversation_id, 0, question, False, [])
    turn.save_state(checkpoint)
    hits = checkpoint.metadata["hits"]
    checkpoint.metadata["hits"] = dict(sorted(hits.items()))
    resumed = ChatTurn(request, session, question, [], False, checkpoint)
    assert resumed.retrieval.repair_keys()[0] == exact["key"]


async def test_public_followup_with_a_private_history_fragment_uses_local_search():
    now = datetime(2026, 12, 18, tzinfo=UTC)
    history = [{"question": "学号:2026000101。校园网公开报修电话在哪里查？", "references": []}]
    harness = build_harness("那报修窗口几点关门？", history, academic_calendar(now), now)
    index = SimpleNamespace(search=AsyncMock(return_value=[]))
    embedder = SimpleNamespace(embed=AsyncMock())
    search = HybridSearch(index, harness, embedder)
    assert "2026000101" in harness.query(["报修"], [])
    assert await search.search(Query(["报修"]), []) == []
    embedder.embed.assert_not_awaited()


def test_native_citations_validate_document_range_and_measure_answer_offsets():
    answer = "📅 上午九点。下午两点。"
    documents = [Document(3, "入场通知", "上午九点截止。"), Document(7, "六级通知", "下午两点开始。")]
    blocks = [
        {
            "type": "text",
            "text": "📅 上午九点。",
            "citations": [
                {
                    "type": "char_location",
                    "document_index": 0,
                    "start_char_index": 0,
                    "end_char_index": 4,
                    "cited_text": "上午九点",
                }
            ],
        },
        {
            "type": "text",
            "text": "下午两点。",
            "citations": [
                {
                    "type": "char_location",
                    "document_index": 1,
                    "start_char_index": 0,
                    "end_char_index": 4,
                    "cited_text": "下午两点",
                }
            ],
        },
    ]
    numbers, anchors, invalid = native_anchors(answer, blocks, documents)
    assert numbers == {3, 7} and not invalid
    assert anchors == [{"offset": 8, "numbers": [3]}, {"offset": 13, "numbers": [7]}]
    blocks[1]["citations"][0]["end_char_index"] = 999
    assert native_anchors(answer, blocks, documents) == ({3}, anchors[:1], True)
