import time
from concurrent.futures import Future

from psycopg import Connection


def wait_for_blocker(
    db: Connection, future: Future, blocker: int, *, refresh_snapshot: bool
) -> int:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if future.done():
            raise AssertionError(("request bypassed PostgreSQL lock", future.result()))
        if refresh_snapshot:
            db.execute("select pg_stat_clear_snapshot()")
        rows = db.execute(
            "select pid from pg_stat_activity where %s = any(pg_blocking_pids(pid))",
            (blocker,),
        ).fetchall()
        if rows:
            assert len(rows) == 1, rows
            return rows[0][0]
        time.sleep(0.02)
    raise AssertionError(("request never waited for PostgreSQL lock", blocker))
