"""Unit tests for multi-domain Knowledge Base storage migration & RBAC isolation."""
from __future__ import annotations

from contextlib import closing
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


class TestMultiDomainKnowledgeStore(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_auth_db = os.environ.get("AUTH_DB_PATH")
        self._orig_gov_engine = os.environ.get("GOV_DB_ENGINE")
        self._tmpdir = tempfile.TemporaryDirectory(prefix="hanyue_kb_test_")
        os.environ["AUTH_DB_PATH"] = str(Path(self._tmpdir.name) / "accounts.sqlite3")
        os.environ["GOV_DB_ENGINE"] = "sqlite"

    def tearDown(self) -> None:
        if self._orig_auth_db is None:
            os.environ.pop("AUTH_DB_PATH", None)
        else:
            os.environ["AUTH_DB_PATH"] = self._orig_auth_db
        if self._orig_gov_engine is None:
            os.environ.pop("GOV_DB_ENGINE", None)
        else:
            os.environ["GOV_DB_ENGINE"] = self._orig_gov_engine
        self._tmpdir.cleanup()

    def test_fresh_init_seeds_four_domains_and_rbac_isolates_schedule(self) -> None:
        from app import governance, knowledge_bridge

        knowledge_bridge._DOMAIN_MIGRATED = False
        governance.init_governance()
        knowledge_bridge.init_knowledge_store()

        with closing(governance.gov_db()) as conn:
            groups = [dict(r) for r in conn.execute("SELECT * FROM kb_groups ORDER BY id").fetchall()]

        domains = {g["domain_code"] for g in groups}
        self.assertTrue({"finance", "schedule", "product", "hr"}.issubset(domains))

        guest_gids, guest_domains, allow_legacy, _ = knowledge_bridge._resolve_user_kb_rbac(
            {"username": "guest_demo", "role": "guest", "id": 0},
            groups,
        )
        self.assertIsNotNone(guest_gids)
        self.assertIsNotNone(guest_domains)
        self.assertTrue(allow_legacy)
        self.assertIn("finance", guest_domains)
        self.assertIn("product", guest_domains)
        self.assertIn("hr", guest_domains)
        self.assertNotIn("schedule", guest_domains)

        restricted_ids = {g["id"] for g in groups if g["visibility"] == "restricted"}
        self.assertTrue(restricted_ids.isdisjoint(set(guest_gids or [])))

        admin_gids, admin_domains, admin_legacy, _ = knowledge_bridge._resolve_user_kb_rbac(
            {"username": "admin", "role": "admin", "id": 1},
            groups,
        )
        self.assertIsNone(admin_gids)
        self.assertIsNone(admin_domains)
        self.assertTrue(admin_legacy)

    def test_legacy_sqlite_table_migrates_domain_code_to_finance(self) -> None:
        from app import knowledge_bridge

        gov_path = Path(self._tmpdir.name) / "governance.sqlite3"
        conn = sqlite3.connect(str(gov_path))
        conn.execute(
            """
            CREATE TABLE kb_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                group_name TEXT NOT NULL UNIQUE,
                group_desc TEXT NOT NULL DEFAULT '',
                is_default INTEGER NOT NULL DEFAULT 0,
                owner_group TEXT NOT NULL DEFAULT 'trial_readonly',
                visibility TEXT NOT NULL DEFAULT 'public',
                created_by TEXT NOT NULL DEFAULT 'admin',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "INSERT INTO kb_groups(group_name, created_at, updated_at) VALUES ('Legacy Finance Group', '2026-01-01', '2026-01-01')"
        )
        conn.commit()
        conn.close()

        knowledge_bridge._DOMAIN_MIGRATED = False
        knowledge_bridge.init_knowledge_store()

        conn = sqlite3.connect(str(gov_path))
        cols = [r[1] for r in conn.execute("PRAGMA table_info(kb_groups)").fetchall()]
        self.assertIn("domain_code", cols)
        legacy_domain = conn.execute(
            "SELECT domain_code FROM kb_groups WHERE group_name='Legacy Finance Group'"
        ).fetchone()[0]
        self.assertEqual(legacy_domain, "finance")
        conn.close()

    def test_multidomain_faqs_and_sample_templates(self) -> None:
        from app import knowledge_bridge

        faq_domains = {item.get("domain") for item in knowledge_bridge.KB_QUICK_FAQS}
        self.assertEqual(faq_domains, {"finance", "schedule", "product", "hr"})
        sample_domains = {item.get("domain_code") for item in knowledge_bridge.SAMPLE_MD_TEMPLATES}
        self.assertTrue({"finance", "schedule", "product", "hr"}.issubset(sample_domains))


if __name__ == "__main__":
    unittest.main()
