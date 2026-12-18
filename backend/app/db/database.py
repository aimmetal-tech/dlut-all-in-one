import os
from contextlib import asynccontextmanager
from typing import Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import MetaData, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import registry

CORE_TABLES = {"outcomes", "changes"}
ROLLBACK_REVISION = "add_agent_checkpoints"
QQ_REMOVED_REVISION = "remove_qq"


def database_url(value: str | None = None):
    url = make_url(value or os.environ["DATABASE_URL"])
    if url.get_backend_name() != "postgresql":
        raise RuntimeError("需要 PostgreSQL 数据库。")
    return url.set(drivername="postgresql+psycopg")


class Database:
    """Reflect installed tables once. Only primary-key tables have ORM identity."""

    def __init__(self, url: str | None = None):
        dsn = database_url(url).set(drivername="postgresql+asyncpg")
        options = str(dsn.query.get("options", ""))
        settings = {}
        if options.startswith("-csearch_path="):
            settings["search_path"] = options.split("=", 1)[1]
            dsn = dsn.difference_update_query(["options"])
        self.engine = create_async_engine(
            dsn,
            connect_args={"server_settings": settings},
            pool_size=5,
            max_overflow=3,
            pool_pre_ping=True,
            hide_parameters=True,
        )
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        self.metadata = MetaData()
        self.mapper = registry(metadata=self.metadata)
        self.models: dict[str, Any] = {}

    async def open(self):
        # Register vector(1024) before reflection, including on connections to a fresh database.
        from sqlalchemy.dialects.postgresql.base import ischema_names

        ischema_names["vector"] = Vector
        async with self.engine.connect() as conn:
            await conn.run_sync(lambda c: self.metadata.reflect(c, only=lambda name, _: name in TABLES))
        if set(self.metadata.tables) != TABLES:
            raise RuntimeError("数据表不完整，请运行数据库迁移。")
        for table in self.metadata.tables.values():
            if table.name in CORE_TABLES:
                continue
            model = type(table.name.title().replace("_", ""), (), {})
            self.mapper.map_imperatively(model, table)
            self.models[table.name] = model
        self.mapper.configure()

    @asynccontextmanager
    async def transaction(self):
        async with self.sessions.begin() as session:
            yield session

    async def ready(self):
        async with self.engine.connect() as conn:
            return bool(
                await conn.scalar(
                    text(
                        "SELECT to_regtype('vector') IS NOT NULL AND EXISTS "
                        "(SELECT 1 FROM alembic_version WHERE version_num IN (:rollback, :current))"
                    ),
                    {"rollback": ROLLBACK_REVISION, "current": QQ_REMOVED_REVISION},
                )
            )

    async def close(self):
        self.mapper.dispose()
        await self.engine.dispose()


TABLES = {
    "users",
    "invites",
    "sessions",
    "conversations",
    "turns",
    "profiles",
    "follows",
    "proposals",
    "consumed",
    "matters",
    "matter_sources",
    "reviews",
    "impacts",
    "outcomes",
    "muted",
    "commands",
    "agenda_queue",
    "learning",
    "signals",
    "rule_modes",
    "evaluations",
    "changes",
    "feeds",
    "notices",
    "notice_versions",
    "notice_facts",
    "jobs",
    "files",
    "attachments",
    "passages",
    "agent_checkpoints",
}
