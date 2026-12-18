import asyncio
import hashlib
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from time import perf_counter
from uuid import uuid4

from sqlalchemy import create_engine

from app.db.database import Database, database_url
from app.db.migrate import migrate

SAMPLES = json.loads(
    (Path(__file__).parents[1] / "datasets" / "samples.json").read_text(encoding="utf-8")
)


def report(value):
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False), flush=True)


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str).encode()
    ).hexdigest()


def ms(since):
    return round((perf_counter() - since) * 1000, 2)


def ranks(keys, targets):
    found = {key: i for i, key in enumerate(keys, 1)}
    return [found.get(key, 0) for key in targets]


def metrics(samples):
    def mean(fn):
        return round(sum(map(fn, samples)) / len(samples), 4) if samples else 0

    return {
        "recall10": mean(lambda row: sum(0 < rank <= 10 for rank in row) / len(row)),
        "recall20": mean(lambda row: sum(0 < rank <= 20 for rank in row) / len(row)),
        "mrr": mean(lambda row: max((1 / rank for rank in row if rank), default=0)),
    }


@asynccontextmanager
async def scratch(prefix):
    url = database_url(os.getenv("TEST_DATABASE_URL") or os.environ["DATABASE_URL"])
    schema = f"{prefix}_{uuid4().hex}"
    root = create_engine(url, hide_parameters=True)
    scoped = url.update_query_dict({"options": "-csearch_path=" + schema + ",public"})
    async_db = Database(scoped.render_as_string(hide_password=False))
    try:
        with root.begin() as conn:
            conn.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
        await asyncio.to_thread(migrate, scoped.render_as_string(hide_password=False))
        yield async_db
    finally:
        await async_db.close()
        try:
            with root.begin() as conn:
                conn.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        finally:
            root.dispose()
