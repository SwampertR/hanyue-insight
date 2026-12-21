"""Unit tests for NL2SQL 6-node SSE pipeline trace, timing persistence, and audit decoding."""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(ROOT / "scripts"))

from fastapi.testclient import TestClient  # noqa: E402

import seed_demo_data  # noqa: E402
from app import governance, main, settings  # noqa: E402
from app.auth import current_account, admin_account  # noqa: E402
from app.planner import ModelUnavailable  # noqa: E402


def _parse_sse_frames(raw_text: str) -> list[tuple[str, dict]]:
    frames: list[tuple[str, dict]] = []
    for block in raw_text.replace("\r\n", "\n").split("\n\n"):
        lines = [ln for ln in block.split("\n") if ln.strip()]
        if not lines:
            continue
        ev_type = ""
        data_lines: list[str] = []
        for ln in lines:
            if ln.startswith("event:"):
                ev_type = ln[6:].strip()
            elif ln.startswith("data:"):
                data_lines.append(ln[5:].strip())
        if ev_type and data_lines:
            frames.append((ev_type, json.loads("\n".join(data_lines))))
    return frames


class TestPipelineTracker(unittest.TestCase):
    def test_lifecycle_transitions_and_accumulation(self) -> None:
        import time

        tracker = main.PipelineTracker(time.perf_counter())
        self.assertEqual([s["id"] for s in tracker.steps], [sid for sid, _ in main.PIPELINE_DEFS])
        self.assertTrue(all(s["status"] == "pending" for s in tracker.steps))

        tracker.start("receive", "预处理")
        tracker.start("decompose", "拆解")
        # Previous running node must auto-complete to avoid dual spinners
        self.assertEqual(tracker.steps[0]["status"], "done")
        self.assertEqual(tracker.steps[1]["status"], "running")

        tracker.done("decompose", 1.24, "拆解为 2 个子意图")
        tracker.add_ms("parse", 4.5)
        tracker.add_ms("parse", 5.5)
        tracker.finish_acc("parse", "FAQ 直达 + 规则编译")
        p_step = tracker.steps[2]
        self.assertEqual(p_step["status"], "done")
        self.assertEqual(p_step["duration_ms"], 10.0)
        self.assertEqual(p_step["duration_s"], 0.01)

        payload = tracker.sse_payload("query", "执行中", "execute")
        self.assertEqual(payload["active_step"], "execute")
        self.assertEqual(len(payload["steps"]), 6)
        self.assertGreaterEqual(payload["elapsed_ms"], 0.0)

    def test_fail_marks_downstream_skipped(self) -> None:
        import time

        tracker = main.PipelineTracker(time.perf_counter())
        tracker.done("receive", 0.5, "ok")
        tracker.done("decompose", 0.3, "单意图")
        tracker.fail("parse", "未识别指标", 3.2)
        by_id = {s["id"]: s for s in tracker.steps}
        self.assertEqual(by_id["receive"]["status"], "done")
        self.assertEqual(by_id["decompose"]["status"], "done")
        self.assertEqual(by_id["parse"]["status"], "error")
        self.assertEqual(by_id["parse"]["duration_ms"], 3.2)
        for downstream in ("validate", "execute", "merge"):
            self.assertEqual(by_id[downstream]["status"], "skipped")


class TestAskPipelineEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        from datetime import date

        cls._class_tmp = tempfile.TemporaryDirectory()
        cls.demo_db = Path(cls._class_tmp.name) / "demo.sqlite3"
        dataset = seed_demo_data.generate_dataset(date.today())
        seed_demo_data.write_sqlite(cls.demo_db, dataset)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._class_tmp.cleanup()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self.tmp.name)
        self.auth_db = self.tmp_dir / "accounts.sqlite3"

        self.env_patch = patch.dict(
            os.environ,
            {
                "DATA_BACKEND": "sqlite",
                "SQLITE_PATH": str(self.demo_db),
                "AUTH_DB_PATH": str(self.auth_db),
                "GOV_DB_NAME": "",
                "GOV_DB_USER": "",
            },
            clear=False,
        )
        self.env_patch.start()
        self.orig_backend = settings.DATA_BACKEND
        self.orig_sqlite_path = settings.SQLITE_PATH
        settings.DATA_BACKEND = "sqlite"
        settings.SQLITE_PATH = self.demo_db

        # Initialize governance schema on temp SQLite DB
        governance.init_governance()

        self.admin_user = {"username": "yuehan", "role": "admin", "branch": None, "status": "active"}
        self.viewer_user = {"username": "viewer1", "role": "viewer", "branch": None, "status": "active"}
        main.app.dependency_overrides[current_account] = lambda: self.admin_user
        main.app.dependency_overrides[admin_account] = lambda: self.admin_user
        self.client = TestClient(main.app)

    def tearDown(self) -> None:
        main.app.dependency_overrides.clear()
        settings.DATA_BACKEND = self.orig_backend
        settings.SQLITE_PATH = self.orig_sqlite_path
        self.env_patch.stop()
        self.tmp.cleanup()

    def _assert_all_done_steps(self, steps: list[dict]) -> None:
        self.assertEqual([s["id"] for s in steps], [sid for sid, _ in main.PIPELINE_DEFS])
        for s in steps:
            self.assertEqual(s["status"], "done", f"Step {s['id']} not done: {s}")
            self.assertIsInstance(s["duration_ms"], (int, float))
            self.assertGreaterEqual(s["duration_ms"], 0.0)
            self.assertIsInstance(s["duration_s"], (int, float))
            self.assertGreaterEqual(s["duration_s"], 0.0)

    def test_stream_single_faq_and_persistence(self) -> None:
        resp = self.client.post("/api/ask/stream", json={"question": "当前金额逾期率是多少"})
        self.assertEqual(resp.status_code, 200)
        frames = _parse_sse_frames(resp.text)
        events = [name for name, _ in frames]
        self.assertIn("progress", events)
        self.assertEqual(events[-1], "final")

        progress_frames = [data for name, data in frames if name == "progress"]
        self.assertTrue(all("steps" in pf and len(pf["steps"]) == 6 for pf in progress_frames))

        final_data = frames[-1][1]
        self._assert_all_done_steps(final_data["pipeline_steps"])

        # Verify persisted in query_logs and decoded by admin_overview
        overview = self.client.get("/api/admin/analytics/overview")
        self.assertEqual(overview.status_code, 200)
        logs = overview.json()["recent_logs"]
        self.assertGreaterEqual(len(logs), 1)
        self.assertIsInstance(logs[0]["pipeline_steps"], list)
        self.assertEqual(len(logs[0]["pipeline_steps"]), 6)

    def test_stream_rules_and_sync_ask(self) -> None:
        resp_sse = self.client.post("/api/ask/stream", json={"question": "近三天新增用户数"})
        self.assertEqual(resp_sse.status_code, 200)
        frames = _parse_sse_frames(resp_sse.text)
        self.assertEqual(frames[-1][0], "final")
        self._assert_all_done_steps(frames[-1][1]["pipeline_steps"])

        resp_sync = self.client.post("/api/ask", json={"question": "当前金额逾期率是多少"})
        self.assertEqual(resp_sync.status_code, 200)
        self._assert_all_done_steps(resp_sync.json()["pipeline_steps"])

    def test_stream_multi_intent(self) -> None:
        q = "当前金额逾期率是多少？各分行金额逾期率排名"
        resp = self.client.post("/api/ask/stream", json={"question": q})
        self.assertEqual(resp.status_code, 200)
        frames = _parse_sse_frames(resp.text)
        self.assertEqual(frames[-1][0], "final")
        final_data = frames[-1][1]
        self.assertTrue(final_data.get("multi_intent"))
        steps = final_data["pipeline_steps"]
        self._assert_all_done_steps(steps)
        self.assertIn("2", steps[1]["detail"])

    def test_stream_clarification_marks_error_and_skipped(self) -> None:
        with patch.object(main, "llm_multi_plan", side_effect=ModelUnavailable("test offline")):
            resp = self.client.post("/api/ask/stream", json={"question": "今天天气怎么样"})
        self.assertEqual(resp.status_code, 200)
        frames = _parse_sse_frames(resp.text)
        self.assertEqual(frames[-1][0], "failure")
        fail_data = frames[-1][1]
        self.assertEqual(fail_data["kind"], "clarification")
        by_id = {s["id"]: s for s in fail_data["pipeline_steps"]}
        self.assertEqual(by_id["receive"]["status"], "done")
        self.assertEqual(by_id["decompose"]["status"], "done")
        self.assertEqual(by_id["parse"]["status"], "error")
        self.assertEqual(by_id["validate"]["status"], "skipped")
        self.assertEqual(by_id["execute"]["status"], "skipped")
        self.assertEqual(by_id["merge"]["status"], "skipped")

        overview = self.client.get("/api/admin/analytics/overview").json()
        clar_logs = [lg for lg in overview["recent_logs"] if lg["intent_type"] == "clarification"]
        self.assertGreaterEqual(len(clar_logs), 1)
        self.assertEqual(len(clar_logs[0]["pipeline_steps"]), 6)

    def test_stream_trial_restricted_includes_pipeline_steps(self) -> None:
        main.app.dependency_overrides[current_account] = lambda: self.viewer_user
        resp = self.client.post("/api/ask/stream", json={"question": "近三天新增用户数"})
        self.assertEqual(resp.status_code, 200)
        frames = _parse_sse_frames(resp.text)
        self.assertEqual(frames[-1][0], "failure")
        self.assertEqual(frames[-1][1]["kind"], "trial_restricted")
        by_id = {s["id"]: s for s in frames[-1][1]["pipeline_steps"]}
        self.assertEqual(by_id["parse"]["status"], "error")
        self.assertEqual(by_id["execute"]["status"], "skipped")

    def test_sqlite_legacy_migration_adds_pipeline_steps(self) -> None:
        legacy_path = self.tmp_dir / "governance.sqlite3"
        conn = sqlite3.connect(legacy_path)
        conn.execute("DROP TABLE IF EXISTS query_logs")
        conn.execute(
            """CREATE TABLE query_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trace_id TEXT NOT NULL,
                username TEXT NOT NULL DEFAULT 'guest',
                question TEXT NOT NULL,
                intent_type TEXT NOT NULL,
                metric_code TEXT NOT NULL DEFAULT '',
                sql_text TEXT NOT NULL DEFAULT '',
                sql_valid INTEGER NOT NULL DEFAULT 1,
                elapsed_ms REAL NOT NULL DEFAULT 0,
                error_message TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )"""
        )
        conn.commit()
        conn.close()

        governance.record_query_event(
            trace_id="t-legacy",
            username="yuehan",
            question="迁移测试",
            intent_type="faq",
            metric_code="LOAN_OVERDUE_PRINCIPAL_RATE",
            elapsed_ms=12.5,
            pipeline_steps=[{"id": "receive", "label": "接收与预处理", "status": "done", "duration_ms": 1.2, "duration_s": 0.001, "detail": "ok"}],
        )
        conn2 = sqlite3.connect(legacy_path)
        cols = [r[1] for r in conn2.execute("PRAGMA table_info(query_logs)").fetchall()]
        row = conn2.execute("SELECT pipeline_steps FROM query_logs WHERE trace_id = 't-legacy'").fetchone()
        conn2.close()
        self.assertIn("pipeline_steps", cols)
        self.assertEqual(len(json.loads(row[0])), 1)


if __name__ == "__main__":
    unittest.main()
