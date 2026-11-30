"""Environment-driven application configuration (zero hardcoded secrets)."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Data backend: "sqlite" (built-in zero-config demo) or "mysql" (production warehouse)
DATA_BACKEND = os.getenv("DATA_BACKEND", "sqlite").strip().lower()

# Production MySQL read-only warehouse settings (used when DATA_BACKEND=mysql)
DB_HOST = os.getenv("DB_HOST", "127.0.0.1")
DB_PORT = int(os.getenv("DB_PORT", "3306"))
DB_USER = os.getenv("DB_USER", "finance_ro")
DB_PASSWORD = os.getenv("DB_PASSWORD", "")
DB_NAME = os.getenv("DB_NAME", "finance_dw")
MYSQL_QUERY_TIMEOUT_MS = int(os.getenv("MYSQL_QUERY_TIMEOUT_MS", "5000"))

# Built-in SQLite path (used when DATA_BACKEND=sqlite)
SQLITE_PATH = Path(os.getenv("SQLITE_PATH", str(ROOT / "data" / "demo_finance.sqlite3")))
