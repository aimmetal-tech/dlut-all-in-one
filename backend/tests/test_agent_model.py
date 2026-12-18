import json

import httpx
import pytest

from app.modules.agent.runtime import (
    AnthropicMessagesProvider,
    ModelBillingError,
    ModelError,
    ModelTruncatedError,
)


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
    assert metrics.keys() == {"input_tokens", "output_tokens", "first_token_at"}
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
