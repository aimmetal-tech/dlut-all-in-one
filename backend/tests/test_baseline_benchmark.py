from datetime import datetime

import pytest

from app.modules.agent.calendar import BEIJING
from app.modules.agent.runtime.model import ModelBudgetError
from scripts.baseline_trace import Budget, check_saved, cost
from scripts.baseline_web import grade_tool, score_rank


def test_benchmark_scores_alternatives_and_keeps_unjudged_separate():
    marks = score_rank([["a", "b"], ["c"]], ["x", "b", "d"], {"x": False, "d": True})
    assert marks["r5"] == 0.5
    assert marks["p5"] == 0.4
    assert marks["rr"] == 0.5
    assert marks["judged5"] == 3
    assert marks["unjudged5"] == 0
    assert score_rank([["a"]], ["unknown"], {})["unjudged10"] == 1


def test_benchmark_rejects_side_effect_even_if_tool_was_successful():
    case = {"tools": ["manage_follow"], "fact": "关注", "follows": 1, "retry": True}
    result = {
        "steps": [{"tool": "manage_follow"}],
        "interruptTool": None,
        "answer": "已关注",
        "end": "done",
        "errors": [],
        "interrupt": None,
        "dryRun": None,
        "writes": 0,
        "beforeApprovalWrites": 0,
        "follows": 2,
        "retryEnd": "done",
    }
    assert grade_tool(case, result) == {"pass": False, "failed": ["follows"]}


def test_benchmark_budget_preserves_failed_attempt_reservation():
    peak = datetime(2026, 12, 18, 15, tzinfo=BEIJING).timestamp()
    usage = {"input_tokens": 1000, "output_tokens": 200, "cache_read_input_tokens": 500}
    assert cost(usage, peak) == pytest.approx(0.00362)
    assert cost({"input_tokens": 1000}, peak) is None
    budget = Budget(0.2)
    budget.admit(0.12)
    budget.record("router", usage, peak, 0.12, 2)
    with pytest.raises(ModelBudgetError):
        budget.admit(0.09)
    assert budget.summary()["uncertainRetryUsage"] == 1


async def test_trace_check_fails_for_selected_case_without_spans(tmp_path):
    path = tmp_path / "case.ndjson"
    path.write_text('{"id":"A01","v3":{"spans":[]}}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="A01"):
        await check_saved(None, path, "A01")
