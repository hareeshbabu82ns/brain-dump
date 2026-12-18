from pathlib import Path

from procrastinate.schema import SchemaManager
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import settings

pool = ConnectionPool(settings.database_url, kwargs={"row_factory": dict_row}, open=False)

_MIGRATE_LOCK = 0x6272646D  # "brdm": the API and the worker may both migrate at start


def migrate() -> None:
    """Apply every SQL file in migrations/ in name order (each must be safe to run twice), then
    create Procrastinate's job tables if they are missing. The API and the worker both call this
    when they start; an advisory lock makes the second one wait for the first.

    Procrastinate's schema is applied only once, on an empty database. After upgrading
    Procrastinate to a version with new migrations, apply them by hand (see its docs)."""
    folder = Path(__file__).resolve().parent.parent / "migrations"
    with pool.connection() as conn, conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (_MIGRATE_LOCK,))
        for path in sorted(folder.glob("*.sql")):
            conn.execute(path.read_text())
        if conn.execute("SELECT to_regclass('procrastinate_jobs') IS NULL AS missing").fetchone()["missing"]:
            conn.execute(SchemaManager.get_schema())
