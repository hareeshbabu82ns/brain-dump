"""`python -m app.migrate`: create or update the database schema, then exit (run before the worker)."""
from .db import migrate, pool

if __name__ == "__main__":
    pool.open()
    try:
        migrate()
    finally:
        pool.close()
