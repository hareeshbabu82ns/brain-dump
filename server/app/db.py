from pathlib import Path

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import settings

pool = ConnectionPool(settings.database_url, kwargs={"row_factory": dict_row}, open=False)


def migrate() -> None:
    """Apply every SQL file in migrations/ in name order. Each file must be safe to run twice."""
    folder = Path(__file__).resolve().parent.parent / "migrations"
    with pool.connection() as conn:
        for path in sorted(folder.glob("*.sql")):
            conn.execute(path.read_text())
