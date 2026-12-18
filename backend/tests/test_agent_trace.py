import asyncio
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from app.modules.agent.cozeloop import Trace, TraceConfig, tasks


@pytest.fixture
def receiver(monkeypatch):
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            calls.append(
                (
                    self.path,
                    self.headers.get("Authorization"),
                    json.loads(self.rfile.read(int(self.headers["Content-Length"]))),
                )
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"code":0}')

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        monkeypatch.setenv("COZELOOP_TRACING", "true")
        monkeypatch.setenv("COZELOOP_API_TOKEN", "coze-fixture")
        monkeypatch.setenv("COZELOOP_WORKSPACE_ID", "12345678")
        monkeypatch.setenv("COZELOOP_API_BASE_URL", f"http://127.0.0.1:{server.server_port}")
        monkeypatch.setenv("COZELOOP_PROJECT", "trace-fixture")
        monkeypatch.setenv("COZELOOP_ENVIRONMENT", "test")
        monkeypatch.setenv("LLM_API_KEY", "model-fixture-key")
        monkeypatch.setenv("COZELOOP_TRACING_SAMPLING_RATE", "1")
        try:
            yield calls
        finally:
            server.shutdown()
            worker.join()


@pytest.mark.parametrize(("capture", "private"), [(False, False), (True, False), (True, True)])
async def test_cozeloop_uploads_only_allowed_payload(receiver, monkeypatch, capture, private):
    monkeypatch.setenv("COZELOOP_CAPTURE_CONTENT", str(capture).lower())
    config = TraceConfig.sampled()
    assert config is not None
    trace = Trace(
        config,
        ["fixture-account", "default", 1],
        False,
        {"question": "示例问题 model-fixture-key", "password": "fixture-private-password"},
    )
    model = trace.start("agent.model", "model", round_number=1)
    trace.content(
        model,
        {
            "memo": "fixture detail",
            "embedding": [0.5] * 1024,
            "studentNumber": "fixture-private-student",
            "cookie": "fixture-private-cookie",
        },
    )
    trace.model_usage(model, {"input_tokens": 4, "output_tokens": 2, "cache_read_input_tokens": 3})
    trace.close(model)
    search = trace.start("notices.search", "retriever", parent=model)
    search["output"].update(hits=[{"key": "campus/1", "bm25": -1.0}])
    trace.close(search)
    trace.private = private
    trace.visible()
    trace.finish("saved", "示例答复", [{"key": "campus/1", "number": 1}])
    await asyncio.gather(*tasks)
    assert len(receiver) == 1
    path, authorization, payload = receiver[0]
    assert (path, authorization) == ("/v1/loop/traces/ingest", "Bearer coze-fixture")
    root, model, retrieval = payload["spans"]
    assert model["parent_id"] == root["span_id"] and retrieval["parent_id"] == model["span_id"]
    assert model["tags_long"]["tokens"] == 9
    assert {span["tags_string"]["thread_id"] for span in payload["spans"]} == {
        root["tags_string"]["thread_id"]
    }
    assert all(
        span["tags_string"]["project"] == "trace-fixture" and span["tags_string"]["channel"] == "web"
        for span in payload["spans"]
    )
    model_content = json.loads(model["input"])
    if capture and not private:
        assert model_content["memo"] == "fixture detail" and model_content["embedding"] == {
            "type": "vector",
            "length": 1024,
        }
        assert json.loads(root["output"])["answer"] == "示例答复"
    else:
        assert model_content == {} and "answer" not in json.loads(root["output"])
    content = json.dumps(payload, ensure_ascii=False)
    assert all(
        value not in content
        for value in (
            "model-fixture-key",
            "fixture-account",
            "fixture-private-password",
            "fixture-private-student",
            "fixture-private-cookie",
            "coze-fixture",
        )
    )
