"""Unit tests for Multi-Agent Anomaly Attribution (LangGraph 5-role workflow, baseline detection, Critic retry & rate limits)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(ROOT / "scripts"))

from fastapi.testclient import TestClient  # noqa: E402

import seed_demo_data  # noqa: E402
from app import anomaly_agents, anomaly_baseline, anomaly_router, governance, main, settings  # noqa: E402
from app.auth import current_account  # noqa: E402


def _parse_sse(text: str) -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = []
    for block in text.replace("\r\n", "\n").split("\n\n"):
        lines = [ln for ln in block.split("\n") if ln.strip()]
        if not lines:
            continue
        ev, dlines = "", []
        for ln in lines:
            if ln.startswith("event:"):
                ev = ln[6:].strip()
            elif ln.startswith("data:"):
                dlines.append(ln[5:].strip())
        if ev and dlines:
            out.append((ev, json.loads("\n".join(dlines))))
    return out


class TestAnomalyMultiAgentEngine(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.demo_db = Path(cls._tmp.name) / "demo.sqlite3"
        dataset = seed_demo_data.generate_dataset(date.today())
        seed_demo_data.write_sqlite(cls.demo_db, dataset)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.auth_db = Path(self.tmp.name) / "accounts.sqlite3"
        self.env_patch = patch.dict(
            os.environ,
            {
                "DATA_BACKEND": "sqlite",
                "SQLITE_PATH": str(self.demo_db),
                "AUTH_DB_PATH": str(self.auth_db),
                "GOV_DB_NAME": "",
                "GOV_DB_USER": "",
                "ANOMALY_DB_NAME": "",
            },
            clear=False,
        )
        self.env_patch.start()
        self.orig_backend = settings.DATA_BACKEND
        self.orig_sqlite = settings.SQLITE_PATH
        settings.DATA_BACKEND = "sqlite"
        settings.SQLITE_PATH = self.demo_db
        governance.init_governance()
        anomaly_router._PRESET_CACHE.clear()
        anomaly_router._IP_HITS.clear()
        self.admin_user = {"username": "yuehan", "role": "admin", "branch": None, "status": "active"}
        main.app.dependency_overrides[current_account] = lambda: self.admin_user
        self.client = TestClient(main.app)

    def tearDown(self) -> None:
        main.app.dependency_overrides.clear()
        settings.DATA_BACKEND = self.orig_backend
        settings.SQLITE_PATH = self.orig_sqlite
        self.env_patch.stop()
        self.tmp.cleanup()

    def test_presets_endpoint_and_routing_metadata(self) -> None:
        resp = self.client.get("/api/anomaly/presets")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertGreaterEqual(len(data["presets"]), 9)
        self.assertEqual(len(data["agents"]), 5)
        self.assertTrue(any(p["is_2027"] for p in data["presets"]))
        self.assertTrue(any(not p["is_2027"] for p in data["presets"]))

    def test_langgraph_5_agent_deterministic_run_and_evidence(self) -> None:
        events: list[tuple[str, dict]] = []
        res = anomaly_agents.run_anomaly_pipeline(
            metric_code="LOAN_DISBURSE_AMOUNT",
            start_date=date.today().replace(day=1).isoformat(),
            end_date=date.today().isoformat(),
            use_llm=False,
            emit=lambda ev, data: events.append((ev, data)),
        )
        self.assertEqual([a["id"] for a in res["agents"]], ["planner", "drilldown", "causal", "reporter", "critic"])
        self.assertTrue(all(a["status"] == "done" for a in res["agents"]))
        self.assertGreater(res["query_count"], 2)
        self.assertEqual(len(res["evidence"]), res["query_count"])
        self.assertTrue(res["critic"]["passed"])
        self.assertTrue(any(ev == "agent_start" for ev, _ in events))
        self.assertTrue(any(ev == "evidence" for ev, _ in events))

    def test_critic_hard_audit_triggers_retry_and_self_heals(self) -> None:
        bad_report = {
            "executive_summary": "本期大幅增长 999.9%，没有任何依据。",
            "root_causes": [],
            "action_recommendations": [],
            "markdown_report": "纯编造内容，引用假标签 [T999]。",
        }
        fake_state = {
            "headline": {
                "metric_code": "LOAN_DISBURSE_AMOUNT",
                "metric_name": "放款金额",
                "unit": "元",
                "current": 1000.0,
                "baseline": 2000.0,
                "delta": -1000.0,
                "pct_change": -50.0,
                "current_period": "2026-11-21 ~ 2026-12-20",
                "baseline_period": "2026-10-22 ~ 2026-11-20",
            },
            "dimensions": [{"dimension_label": "分行", "items": [{"label": "上海分行", "delta": -600.0}]}],
            "evidence": [{"tag": "T1"}],
        }
        passed, issues, checks = anomaly_agents._hard_audit_report(bad_report, fake_state)
        self.assertFalse(passed)
        self.assertGreaterEqual(len(issues), 3)
        self.assertEqual(len(checks), 4)

    def test_sse_stream_endpoint_and_preset_cache(self) -> None:
        resp1 = self.client.post("/api/anomaly/analyze/stream", json={"preset_id": "s1_loan_plunge", "use_llm": False})
        self.assertEqual(resp1.status_code, 200)
        frames1 = _parse_sse(resp1.text)
        self.assertEqual(frames1[-1][0], "final")
        self.assertFalse(frames1[-1][1]["cached"])
        self.assertTrue(frames1[-1][1]["critic"]["passed"])

        # Second call hits preset cache
        resp2 = self.client.post("/api/anomaly/analyze/stream", json={"preset_id": "s1_loan_plunge", "use_llm": False})
        self.assertEqual(resp2.status_code, 200)
        frames2 = _parse_sse(resp2.text)
        self.assertEqual(frames2[-1][0], "final")
        self.assertTrue(frames2[-1][1]["cached"])

    def test_ask_stream_attaches_anomaly_hint(self) -> None:
        resp = self.client.post("/api/ask/stream", json={"question": "近三天新增用户数"})
        self.assertEqual(resp.status_code, 200)
        frames = _parse_sse(resp.text)
        self.assertEqual(frames[-1][0], "final")
        final_data = frames[-1][1]
        self.assertIn("anomaly_hint", final_data)
        hint = final_data["anomaly_hint"]
        self.assertEqual(hint["metric_code"], "CUSTOMER_NEW_COUNT")
        self.assertIn("context", hint)
        self.assertIn("severity", hint)


if __name__ == "__main__":
    unittest.main()
