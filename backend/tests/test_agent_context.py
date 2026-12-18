import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.modules.agent.calendar import academic_calendar, relative_week
from app.modules.agent.harness import build_harness
from app.modules.agent.markdown import citation_numbers, remap_citations
from app.modules.agent.native_citations import Document, native_anchors
from app.modules.agent.rag import public_answer
from app.modules.agent.routing import RemoteIntentClassifier
from app.modules.agent.runtime import MockModel, Session, ToolError
from app.modules.agent.runtime.types import Checkpoint
from app.modules.agent.semantic import HybridSearch, article_filter
from app.modules.agent.tools import ChatTurn
from app.modules.notices.bm25 import Query
from app.modules.notices.embedding import DIMENSIONS, LEGACY_VERSION, SILICONFLOW_MODEL, Embedder
from app.modules.notices.rerank import MODEL as RERANK_MODEL
from app.modules.notices.rerank import SILICONFLOW_RERANK_MODEL, Reranker, RerankError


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


def test_remote_router_defaults_to_the_configured_chat_model(monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "fixture-chat-key")
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fixture-chat-model")
    monkeypatch.delenv("LLM_ROUTER_MODEL", raising=False)
    assert RemoteIntentClassifier.from_env().provider.model == "fixture-chat-model"

    monkeypatch.setenv("LLM_ROUTER_MODEL", "fixture-router-model")
    assert RemoteIntentClassifier.from_env().provider.model == "fixture-router-model"


@pytest.mark.parametrize(
    ("flag", "base", "enabled"),
    [
        (None, None, True),
        ("false", None, False),
        (None, "", False),
    ],
)
def test_reranker_defaults_to_local_ollama(monkeypatch, flag, base, enabled):
    monkeypatch.delenv("NOTICE_RERANK", raising=False)
    monkeypatch.delenv("OLLAMA_BASE_URL", raising=False)
    monkeypatch.delenv("NOTICE_MODEL_PROVIDER", raising=False)
    if flag:
        monkeypatch.setenv("NOTICE_RERANK", flag)
    if base is not None:
        monkeypatch.setenv("OLLAMA_BASE_URL", base)
    instance = Reranker.from_env()
    assert (instance is not None) is enabled
    if instance:
        assert instance.base_url == "http://127.0.0.1:11434"


@pytest.mark.parametrize("order", [[1, 0], [1, 1]])
async def test_ollama_rerank_validates_candidate_order(order):
    def handle(request):
        body = json.loads(request.content)
        assert request.url.path == "/api/chat" and "Authorization" not in request.headers
        assert body["model"] == RERANK_MODEL and body["think"] is False
        return httpx.Response(
            200,
            json={
                "model": RERANK_MODEL,
                "message": {"content": json.dumps({"order": order})},
            },
        )

    client = Reranker("http://localhost:11434", httpx.MockTransport(handle))
    if order == [1, 0]:
        assert await client.order("查考试时间", ["放假公告", "考试安排"]) == order
    else:
        with pytest.raises(RerankError, match="rerank-response"):
            await client.order("查考试时间", ["放假公告", "考试安排"])


async def test_siliconflow_provider_keeps_both_cloud_entrypoints(monkeypatch):
    monkeypatch.setenv("NOTICE_MODEL_PROVIDER", "siliconflow")
    monkeypatch.setenv("EMBEDDING_API_KEY", "independent-vector-key")
    monkeypatch.setenv("LLM_API_KEY", "fixture-chat-key")
    monkeypatch.delenv("NOTICE_RERANK", raising=False)
    embedder, ranker = Embedder.from_env(), Reranker.from_env()
    assert embedder is not None and ranker is not None and embedder.version == LEGACY_VERSION

    def handle(request):
        assert request.url.host == "api.siliconflow.cn"
        assert request.headers["Authorization"] == "Bearer independent-vector-key"
        body = json.loads(request.content)
        if request.url.path == "/v1/embeddings":
            assert body["model"] == SILICONFLOW_MODEL
            return httpx.Response(
                200,
                json={
                    "model": SILICONFLOW_MODEL,
                    "data": [
                        {"index": 1, "embedding": [0, 2] + [0] * (DIMENSIONS - 2)},
                        {"index": 0, "embedding": [2] + [0] * (DIMENSIONS - 1)},
                    ],
                },
            )
        assert request.url.path == "/v1/rerank"
        assert body["model"] == SILICONFLOW_RERANK_MODEL
        return httpx.Response(
            200,
            json={
                "results": [{"index": 0, "relevance_score": 0.1}, {"index": 1, "relevance_score": 0.8}],
            },
        )

    embedder.transport = ranker.transport = httpx.MockTransport(handle)
    left, right = await embedder.embed(["考试通知", "报名通知"])
    assert list(left[:2]) == [1, 0] and list(right[:2]) == [0, 1]
    assert await ranker.order("考试安排", ["班车时刻", "考试日程"]) == [1, 0]


async def test_reranking_preserves_each_clauses_top_fusion_evidence(monkeypatch):
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(db=object())))
    turn = ChatTurn(request, Session("user", "default", 0), "六级几点入场？封楼时哪里自习？", [], False)
    turn.index.wait_for_content = AsyncMock(return_value=True)
    hits = {
        f"campus/{i}": {
            "key": f"campus/{i}",
            "title": f"第{i}号通知",
            "date": "2026-12-14",
            "version": i,
            "matchedTerms": [],
            "snippet": "摘要",
        }
        for i in range(1, 13)
    }
    monkeypatch.setattr(
        HybridSearch,
        "search",
        AsyncMock(
            side_effect=[
                list(hits.values())[:6],
                list(hits.values())[6:],
            ]
        ),
    )
    turn.index.read = AsyncMock(
        side_effect=lambda key: {
            **hits[key],
            "source": "campus",
            "text": "正文",
            "attachments": [],
        }
    )
    turn.index.current = AsyncMock(return_value=True)
    turn.index.evidence = AsyncMock(return_value="")
    ranker = SimpleNamespace(order=AsyncMock(return_value=[3, 2, 1, 0]))

    result = await public_answer(turn, MockModel([[{"type": "text", "text": "时间和地点"}]]), ranker)

    assert result.rerank_calls == 2
    assert list(turn.retrieval.selected)[:6] == [
        "campus/1",
        "campus/7",
        "campus/2",
        "campus/8",
        "campus/6",
        "campus/12",
    ]
    assert [entry.args[1][0] for entry in ranker.order.await_args_list] == [
        "第3号通知\n摘要",
        "第9号通知\n摘要",
    ]
