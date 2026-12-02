"""Unit tests for Hanyue Insight semantic compiler, SQL guardrails, PII masking, dialect adapter, and synthetic seed DB.

Run via:
  python -m unittest discover -s tests -v
or:
  pytest -v
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(ROOT / "scripts"))

from app.catalog import METRICS  # noqa: E402
from app.compiler import compile_query  # noqa: E402
from app.database import execute  # noqa: E402
from app.gov_mysql import translate_sql_for_mysql  # noqa: E402
from app.governance_ext import FORBIDDEN_SQL_RE, SQL_PRESETS, apply_mask  # noqa: E402
from app.planner import Clarification, Plan, business_today, faq_plan, rules, validate_plan  # noqa: E402
from app import settings  # noqa: E402
import seed_demo_data  # noqa: E402


class TestSemanticCompilerAndPlanner(unittest.TestCase):
    def setUp(self) -> None:
        self.today = business_today()
        data = json.loads((ROOT / "eval" / "golden_queries.json").read_text(encoding="utf-8"))
        self.semantic_cases = data["semantic_cases"]

    def test_golden_semantic_queries_and_dual_dialect_compilation(self) -> None:
        for case in self.semantic_cases:
            with self.subTest(case=case["id"]):
                q = case["question"]
                if case["expected_type"] == "clarification":
                    with self.assertRaises(Clarification):
                        plan = faq_plan(q) or rules(q, self.today)
                        validate_plan(plan, self.today)
                else:
                    plan = faq_plan(q) or rules(q, self.today)
                    self.assertIsNotNone(plan, f"Expected semantic plan for: {q}")
                    validated = validate_plan(plan, self.today)
                    self.assertEqual(validated.metric, case["expected_metric"])

                    mysql_sql = compile_query(validated, "mysql", as_of=self.today)
                    sqlite_sql = compile_query(validated, "sqlite", as_of=self.today)
                    mysql_items = mysql_sql if isinstance(mysql_sql, list) else [mysql_sql]
                    sqlite_items = sqlite_sql if isinstance(sqlite_sql, list) else [sqlite_sql]

                    self.assertGreaterEqual(len(mysql_items), 1)
                    self.assertGreaterEqual(len(sqlite_items), 1)
                    for sql_str, _params in mysql_items:
                        self.assertRegex(sql_str.strip(), r"^(SELECT|WITH)\b")
                        self.assertIsNone(FORBIDDEN_SQL_RE.search(sql_str))


class TestSqlSandboxGuardrails(unittest.TestCase):
    def _is_allowed(self, sql: str) -> bool:
        raw = sql.strip().rstrip(";").strip()
        if ";" in raw:
            return False
        if not re.match(r"^(SELECT|WITH)\b", raw, re.IGNORECASE):
            return False
        if FORBIDDEN_SQL_RE.search(raw):
            return False
        return True

    def test_all_adversarial_and_valid_sql_cases(self) -> None:
        data = json.loads((ROOT / "eval" / "golden_queries.json").read_text(encoding="utf-8"))
        for case in data["sql_guardrail_cases"]:
            with self.subTest(case=case["id"], category=case["category"]):
                self.assertEqual(self._is_allowed(case["sql"]), case["expect_allowed"])


class TestPiiMaskingAndMysqlDialect(unittest.TestCase):
    def test_dynamic_pii_masking_rules(self) -> None:
        data = json.loads((ROOT / "eval" / "golden_queries.json").read_text(encoding="utf-8"))
        for case in data["masking_cases"]:
            with self.subTest(case=case["id"], rule=case["rule"]):
                masked = str(apply_mask(case["raw"], case["rule"]))
                self.assertNotEqual(masked, case["raw"])
                self.assertNotIn(case["must_hide"], masked)
                self.assertIn("*", masked)

    def test_mysql_dialect_translation_safety(self) -> None:
        sql = (
            "INSERT OR IGNORE INTO hot_faqs (question, hit_count) "
            "VALUES (?, MAX(hit_count, ?))"
        )
        translated = translate_sql_for_mysql(sql, has_params=True)
        self.assertIn("INSERT IGNORE", translated)
        self.assertIn("GREATEST(", translated)
        self.assertNotIn("INSERT OR IGNORE", translated)
        self.assertEqual(translated.count("%s"), 2)


class TestSyntheticDemoDatabase(unittest.TestCase):
    def test_seed_generator_supports_all_catalog_metrics_and_presets(self) -> None:
        today = date.today()
        dataset = seed_demo_data.generate_dataset(today)
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "demo_finance.sqlite3"
            seed_demo_data.write_sqlite(db_path, dataset)

            old_backend = settings.DATA_BACKEND
            old_sqlite_path = settings.SQLITE_PATH
            try:
                settings.DATA_BACKEND = "sqlite"
                settings.SQLITE_PATH = db_path

                for code in METRICS:
                    plan = validate_plan(Plan(metric=code, parser="rules"), today)
                    compiled = compile_query(plan, "sqlite", as_of=today)
                    items = compiled if isinstance(compiled, list) else [compiled]
                    for sql, params in items:
                        rows = execute(sql, params)
                        self.assertTrue(rows and rows[0]["value"] is not None, f"Empty/NULL value for {code}")

                trend_plan = validate_plan(
                    Plan(metric="WEALTH_AUM", mode="trend", dimension="day", start=today - timedelta(days=30), end=today, parser="rules"),
                    today,
                )
                tsql, tparams = compile_query(trend_plan, "sqlite", as_of=today)
                self.assertGreaterEqual(len(execute(tsql, tparams)), 25)

                for preset in SQL_PRESETS:
                    rows = execute(preset["sql"])
                    self.assertGreater(len(rows), 0, f"Empty rows for preset {preset['id']}")
            finally:
                settings.DATA_BACKEND = old_backend
                settings.SQLITE_PATH = old_sqlite_path


if __name__ == "__main__":
    unittest.main()
