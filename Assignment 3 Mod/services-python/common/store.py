"""Durable storage for the Python services — the same idea as the Node store.

DATABASE_URL set   -> each document is written to this service's own
                      PostgreSQL database before the request is answered.
DATABASE_URL unset -> memory only (local demo and tests), nothing to install.

Each table is (id text PRIMARY KEY, doc jsonb, seq bigserial). seq keeps
insertion order, which the analytics service relies on to replay its events.
"""

from __future__ import annotations

import json
import os
import threading
import time
from typing import Any

ADVERTISE_HOST = os.environ.get("ADVERTISE_HOST", "127.0.0.1")
DEMO = (os.environ.get("SEED_DEMO_DATA", "").lower() == "true") if os.environ.get("SEED_DEMO_DATA") \
    else os.environ.get("NODE_ENV") != "production"


class DocStore:
    def __init__(self, url: str | None = None) -> None:
        self.url = url if url is not None else os.environ.get("DATABASE_URL", "")
        self._conn = None
        self._lock = threading.Lock()
        self._tables: set[str] = set()

    @property
    def enabled(self) -> bool:
        return bool(self.url)

    @property
    def mode(self) -> str:
        return "postgres" if self.enabled else "memory"

    def connect(self, attempts: int = 30, delay: float = 2.0) -> None:
        """Wait for the database (containers start together), then fail loudly."""
        if not self.enabled:
            return
        import psycopg  # only needed when a database is configured

        for i in range(1, attempts + 1):
            try:
                self._conn = psycopg.connect(self.url, autocommit=True)
                return
            except Exception as err:  # noqa: BLE001
                if i == attempts:
                    raise RuntimeError(f"database not reachable: {err}") from err
                time.sleep(delay)

    def _exec(self, sql: str, params: tuple = ()) -> Any:
        with self._lock:
            with self._conn.cursor() as cur:
                cur.execute(sql, params)
                return cur.fetchall() if cur.description else cur.rowcount

    def ensure(self, table: str) -> None:
        if not self.enabled or table in self._tables:
            return
        self._exec(f'CREATE TABLE IF NOT EXISTS "{table}" '
                   '(id text PRIMARY KEY, doc jsonb NOT NULL, seq bigserial)')
        self._tables.add(table)

    def load(self, table: str) -> list[dict[str, Any]]:
        if not self.enabled:
            return []
        self.ensure(table)
        return [row[0] for row in self._exec(f'SELECT doc FROM "{table}" ORDER BY seq')]

    def put(self, table: str, doc_id: str, doc: dict[str, Any], replace: bool = True) -> bool:
        """Writes one document. Returns False if replace=False and it already existed."""
        if not self.enabled:
            return True
        self.ensure(table)
        conflict = "DO UPDATE SET doc = EXCLUDED.doc" if replace else "DO NOTHING"
        count = self._exec(
            f'INSERT INTO "{table}" (id, doc) VALUES (%s, %s) ON CONFLICT (id) {conflict}',
            (doc_id, json.dumps(doc)),
        )
        return bool(count)

    def healthy(self) -> bool:
        if not self.enabled:
            return True
        try:
            self._exec("SELECT 1")
            return True
        except Exception:  # noqa: BLE001
            try:
                self.connect(attempts=1)
                return True
            except Exception:  # noqa: BLE001
                return False
