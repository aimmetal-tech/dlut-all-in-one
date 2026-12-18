import asyncio
import json
import os
import re
from array import array
from datetime import datetime
from ssl import SSLError
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text

from app.modules.agent.runtime import MockModel, ModelError
from app.modules.agent.runtime.model import text as say
from app.modules.agent.runtime.model import use
from app.modules.notices.embedding import VERSION, EmbeddingError
from app.modules.notices.feed import notice_ref
from app.modules.notices.index import NoticeIndex
from app.workers import runner
from scripts import replay as answer_replay
from scripts.common import SAMPLES, scratch
from scripts.proactive import main as proactive_replay
from scripts.replay import answer, grade
from scripts.retrieval import benchmark, save_snapshot


async def test_worker_rechecks_on_start_without_waiting_for_a_new_archive(monkeypatch):
    reviewed = asyncio.Event()
    listener = SimpleNamespace(
        fetchval=AsyncMock(return_value=True),
        add_listener=AsyncMock(),
        execute=AsyncMock(),
        close=AsyncMock(),
        is_closed=lambda: False,
    )

    async def blocked_sync():
        await asyncio.Future()

    async def recheck():
        reviewed.set()

    sync = SimpleNamespace(check=blocked_sync, fill=blocked_sync, close=AsyncMock())
    proactive = SimpleNamespace(recheck=recheck, publish=AsyncMock(), event=AsyncMock())
    monkeypatch.setenv("DATABASE_URL", "postgresql://fixture@localhost/fixture")
    monkeypatch.delenv("DLUT_HEARTBEAT", raising=False)
    monkeypatch.setattr(runner, "RELEASE_GATE", None)
    monkeypatch.setattr(runner.asyncpg, "connect", AsyncMock(return_value=listener))
    monkeypatch.setattr(runner, "NoticeSync", lambda *_: sync)
    monkeypatch.setattr(runner, "Proactive", lambda *_: proactive)
    monkeypatch.setattr(runner, "drain", AsyncMock())

    worker = asyncio.create_task(runner.main())
    try:
        await asyncio.wait_for(reviewed.wait(), timeout=2)
    finally:
        worker.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker


def test_shared_answer_labels_and_regexp_are_compatible():
    cases = SAMPLES["answers"]
    assert len(cases) == 60 and len({sample["id"] for sample in cases}) == 60
    assert sum("parent" in sample for sample in cases) == 6
    assert sum(bool(sample.get("absent")) for sample in cases) == 8
    for sample in cases:
        for pattern in [*sample["facts"], *([sample["forbid"]] if sample.get("forbid") else [])]:
            re.compile(pattern["pattern"])
    sample = next(case for case in cases if case["id"] == "D06")
    assert grade(sample, "2026-09-14 下午5点 [1]", [{"key": "courses/8943", "files": []}], "answered")[
        "pass"
    ]


async def test_compare_alternates_modes_and_retains_each_modes_parent(monkeypatch):
    parent = SAMPLES["answers"][0]
    follow = next(case for case in SAMPLES["answers"] if case.get("parent") == parent["id"])
    follow = {**follow, "file": None}
    monkeypatch.setattr(answer_replay, "SAMPLES", {**SAMPLES, "answers": [parent, follow]})
    now = datetime.fromisoformat("2026-12-18T12:00:00+08:00")
    calls, report = [], []

    async def fake_answer(index, model, embedder, question, history, mode, *, now):
        calls.append((mode, history, now))
        stats = {
            "mode": mode,
            "ms": 10,
            "firstMs": None,
            "searchMs": 0,
            "readMs": 0,
            "modelMs": 8,
            "encodingMs": 0,
            "calls": 1,
            "usageCalls": 1,
            "usage": {"input_tokens": 8},
            "embeddings": 0,
            "semantic": None,
            "end": "answered",
        }
        return stats, {"answer": mode, "reusable": True}, [], [], []

    monkeypatch.setattr(answer_replay, "answer", fake_answer)
    monkeypatch.setattr(answer_replay, "report", report.append)
    assert not await answer_replay.evaluate(None, None, None, ["rag", "agentic"], now, 1)
    assert [mode for mode, _, _ in calls] == ["rag", "agentic", "rag", "agentic", "agentic", "rag"]
    assert all(clock == now for _, _, clock in calls)
    assert [history[0]["publicAnswer"] for _, history, _ in calls[-2:]] == ["agentic", "rag"]
    results = [row for row in report if row["type"] == "summary"]
    assert [(row["overall"]["total"], row["overall"]["usage"]) for row in results] == [
        (2, {"input_tokens": 16})
    ] * 2
    assert [row["attachments"] for row in results] == [{"total": 1, "pass": 0}] * 2


async def test_live_replay_classifies_tls_read_errors():
    model = SimpleNamespace(complete=AsyncMock(side_effect=SSLError("test")))
    embedder = SimpleNamespace(version=VERSION, embed=AsyncMock(side_effect=SSLError("test")))
    with pytest.raises(ModelError):
        await answer_replay.CountedModel(model).complete("", [], [])
    with pytest.raises(EmbeddingError):
        await answer_replay.CountedEmbedder(embedder).embed(["公开通知"])


async def test_offline_rag_and_react_read_public_sample_without_saving_turn(tmp_path):
    first = SAMPLES["answers"][0]
    key = first["sources"][0][0]
    source, number = key.split("/")
    ref = notice_ref(source, number)
    assert ref is not None

    class LocalVectors:
        version = VERSION

        async def embed(self, _):
            return [array("f", [1.0, *([0.0] * 1023)])]

    # No exercise here uses the real model, campus services or external embeddings.
    async with scratch("offline_test") as db:
        index = NoticeIndex(db)
        title = "第44次CCF CSP认证报名通知"
        await index.merge(
            [
                {
                    "source": source,
                    "status": "ok",
                    "notices": [
                        {"source": source, "title": title, "date": "2026-11-17", "url": ref.url},
                    ],
                }
            ],
            archive=False,
        )
        await index.save(key, "第44次CSP报名统一缴费11月29日23:59截止，个人缴费12月6日23:59截止。", [])
        async with db.transaction() as tx:
            await tx.execute(
                text("UPDATE passages SET model=:model,embedding=CAST(:embedding AS vector)"),
                {"model": VERSION, "embedding": json.dumps([1.0, *([0.0] * 1023)])},
            )
        rag = MockModel([[say("报名截止见通知。[1]")]])
        stats, _, refs, _, reads = await answer(index, rag, LocalVectors(), first["question"], [], "rag")
        assert stats["calls"] == stats["embeddings"] == 1
        assert key in reads and refs[0]["key"] == key
        agent = MockModel(
            [
                [use("a", "search_notices", terms=["CSP"])],
                [use("b", "read_notice", keys=[key])],
                [say("报名截止见通知。[1]")],
            ]
        )
        stats, _, refs, _, reads = await answer(
            index, agent, LocalVectors(), "CSP报名什么时候截止？", [], "agentic"
        )
        assert stats["calls"] == 3 and key in reads and refs[0]["key"] == key
        async with db.sessions() as tx:
            assert await tx.scalar(text("SELECT count(*) FROM turns")) == 0
        target = tmp_path / "snapshot.json"
        assert await save_snapshot(db, target)
    assert await benchmark(target, "smoke")


async def test_seven_proactive_replay_cases_use_isolated_database():
    assert os.environ.get("TEST_DATABASE_URL")
    assert await proactive_replay()
