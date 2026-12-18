import asyncio
import json

import httpx
import pytest

from app.modules.agent.runtime import (
    AnthropicMessagesProvider,
    ModelBillingError,
    ModelError,
    ModelTruncatedError,
)
from app.modules.agent.runtime.model import model_deadline


def provider(handler):
    return AnthropicMessagesProvider(
        "fixture-key", "https://example.invalid/v1", "fixture-model", httpx.MockTransport(handler)
    )


def stream(*events):
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content="".join("data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in events),
    )


async def test_stream_blocks_tool_choice_and_cumulative_usage():
    def handler(request):
        assert request.url.path == "/v1/messages"
        assert json.loads(request.content)["tool_choice"] == {"type": "tool", "name": "fixture"}
        return stream(
            {"type": "message_start", "message": {"usage": {"input_tokens": 12, "output_tokens": 1}}},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "测试"}},
            {"type": "content_block_stop", "index": 0},
            {
                "type": "content_block_start",
                "index": 1,
                "content_block": {"type": "tool_use", "id": "tool", "name": "fixture", "input": {}},
            },
            {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": '{"term":'},
            },
            {
                "type": "content_block_delta",
                "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": '"校历"}'},
            },
            {"type": "content_block_stop", "index": 1},
            {
                "type": "message_delta",
                "delta": {"stop_reason": "tool_use"},
                "usage": {"output_tokens": 9},
            },
            {"type": "message_stop"},
        )

    visible = []
    metrics = {}
    blocks = await provider(handler).complete(
        "",
        [],
        [{"name": "fixture"}],
        tool_choice={"type": "tool", "name": "fixture"},
        metrics=metrics,
        on_text=visible.append,
    )
    assert visible == ["测试"]
    assert blocks[1] == {"type": "tool_use", "id": "tool", "name": "fixture", "input": {"term": "校历"}}
    assert metrics.keys() == {"input_tokens", "output_tokens", "first_token_at", "attempts"}
    assert metrics["attempts"] == 1
    assert metrics["input_tokens"] == 12
    assert metrics["output_tokens"] == 9


async def test_json_response_and_billing():
    model = provider(
        lambda _: httpx.Response(
            200,
            json={"content": [{"type": "text", "text": "你好"}], "stop_reason": "end_turn"},
        )
    )
    assert await model.complete("", [], []) == [{"type": "text", "text": "你好"}]
    with pytest.raises(ModelBillingError, match="^$"):
        await provider(lambda _: httpx.Response(402, text="上游余额详情")).complete("", [], [])


async def test_rejects_out_of_order_and_classifies_truncated_arguments():
    async def complete(*events):
        return await provider(lambda _: stream(*events)).complete("", [], [])

    start = {
        "type": "content_block_start",
        "index": 0,
        "content_block": {"type": "tool_use", "id": "tool", "name": "fixture", "input": {}},
    }
    partial = {
        "type": "content_block_delta",
        "index": 0,
        "delta": {"type": "input_json_delta", "partial_json": '{"private":'},
    }
    with pytest.raises(ModelError, match="顺序"):
        await complete(start, {**partial, "index": 1})
    with pytest.raises(ModelTruncatedError):
        await complete(
            start,
            partial,
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "max_tokens"}},
            {"type": "message_stop"},
        )


@pytest.mark.parametrize("connection_failure", [True, False])
async def test_retry_resends_one_identical_model_request(connection_failure):
    requests = []

    def handler(request):
        requests.append(request.content)
        if len(requests) == 1:
            if connection_failure:
                raise httpx.ConnectTimeout("private connection details")
            return httpx.Response(503)
        return httpx.Response(
            200,
            json={
                "content": [{"type": "text", "text": "复查完成"}],
                "stop_reason": "end_turn",
            },
        )

    metrics = {}
    result = await provider(handler).complete(
        "提示词", [{"role": "user", "content": "问题"}], [], metrics=metrics
    )
    assert len(requests) == 2 and requests[0] == requests[1]
    assert result[0]["text"] == "复查完成"
    category = "connect" if connection_failure else "unavailable"
    assert metrics[f"failure_{category}"] == metrics["retry_succeeded"] == 1
    assert metrics["attempts"] == 2


@pytest.mark.parametrize(("status", "attempts"), [(401, 1), (402, 1), (503, 2)])
async def test_retry_terminal_statuses(status, attempts):
    metrics = {}
    with pytest.raises(ModelError):
        await provider(lambda _: httpx.Response(status)).complete("", [], [], metrics=metrics)
    assert metrics["attempts"] == attempts
    assert "retry_succeeded" not in metrics


async def test_retry_respects_deadline_and_cancellation():
    metrics = {}
    with model_deadline(asyncio.get_running_loop().time() + 0.01), pytest.raises(ModelError):
        await provider(lambda _: httpx.Response(503)).complete("", [], [], metrics=metrics)
    assert metrics["attempts"] == 1

    failed = asyncio.Event()

    def handler(_):
        failed.set()
        return httpx.Response(503)

    metrics = {}
    task = asyncio.create_task(provider(handler).complete("", [], [], metrics=metrics))
    await failed.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert metrics["attempts"] == metrics["failure_cancelled"] == 1


async def test_failure_after_text_does_not_retry():
    class Interrupted(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield (
                b'data: {"type":"content_block_start","index":0,'
                b'"content_block":{"type":"text","text":"first"}}\n\n'
            )
            raise httpx.ReadError("private transport message")

    metrics, visible = {}, []
    model = provider(lambda _: httpx.Response(200, stream=Interrupted()))
    with pytest.raises(ModelError, match="暂时无法连接"):
        await model.complete("", [], [], metrics=metrics, on_text=visible.append)
    assert visible == ["first"]
    assert metrics["attempts"] == metrics["failure_transport"] == 1


async def test_messages_json_and_stream_preserve_citations_in_their_text_blocks():
    citation = {
        "type": "char_location",
        "document_index": 1,
        "start_char_index": 0,
        "end_char_index": 2,
        "cited_text": "通知",
    }
    block = {"type": "text", "text": "正文", "citations": [citation]}
    plain = provider(lambda _: httpx.Response(200, json={"content": [block], "stop_reason": "end_turn"}))
    streaming = provider(
        lambda _: stream(
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": "正文"},
            },
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "citations_delta", "citation": citation},
            },
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}},
            {"type": "message_stop"},
        )
    )
    assert await plain.complete("", [], []) == await streaming.complete("", [], []) == [block]
