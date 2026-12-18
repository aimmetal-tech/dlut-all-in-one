"""One migration owner, including upgrades from the Node schema_migrations ledger."""

from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection

from .database import QQ_REMOVED_REVISION, ROLLBACK_REVISION, database_url

ROOT = Path(__file__).resolve().parents[2] / "migrations"
BASE = "legacy_5"


def apply_legacy(conn: Connection, version: int):
    script = (ROOT / "legacy" / f"{version}.sql").read_text(encoding="utf-8")
    conn.exec_driver_sql(script, execution_options={"no_parameters": True})
    conn.execute(text("INSERT INTO schema_migrations(version) VALUES (:v)"), {"v": version})


def structure(conn: Connection, schema: str):
    # Compare column types (including vector dimensions), nullability and key definitions.
    return conn.execute(
        text("""
        SELECT c.relname, a.attnum::int, a.attname, format_type(a.atttypid,a.atttypmod),
               a.attnotnull::text, a.attidentity::text
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=:schema AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
          AND c.relname NOT IN ('alembic_version','schema_migrations')
        UNION ALL
        SELECT c.relname, 0, i.relname, am.amname, x.indisunique::text,
               x.indkey::text || ':' || x.indisprimary::text
        FROM pg_index x JOIN pg_class c ON c.oid=x.indrelid JOIN pg_class i ON i.oid=x.indexrelid
        JOIN pg_am am ON am.oid=i.relam JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=:schema AND c.relname NOT IN ('alembic_version','schema_migrations')
        ORDER BY 1,2,3
    """),
        {"schema": schema},
    ).all()


def validate_legacy(conn: Connection, version: int):
    # Run the reference DDL inside a savepoint. Rollback also removes the scratch schema.
    schema = conn.scalar(text("SELECT current_schema()"))
    actual = structure(conn, schema)
    ref = "baseline_" + uuid4().hex
    savepoint = conn.begin_nested()
    try:
        conn.exec_driver_sql(f'CREATE SCHEMA "{ref}"')
        conn.exec_driver_sql(f'SET LOCAL search_path TO "{ref}",public')
        conn.exec_driver_sql("CREATE TABLE schema_migrations(version int primary key)")
        for v in range(1, version + 1):
            apply_legacy(conn, v)
        expected = structure(conn, ref)
    finally:
        savepoint.rollback()
    if actual != expected:
        raise RuntimeError("现有数据表与记录的迁移版本不符，已停止迁移。")


def migrate(url: str | None = None, *, preserve_rollback: bool = False):
    config = Config()
    config.set_main_option("script_location", str(ROOT))
    engine = create_engine(database_url(url), hide_parameters=True)
    try:
        with engine.begin() as conn:
            conn.execute(text("SELECT pg_advisory_xact_lock(12092158)"))
            current = conn.scalar(text("SELECT to_regclass(current_schema()||'.alembic_version')"))
            if preserve_rollback:
                revision = (
                    conn.scalar(text("SELECT version_num FROM alembic_version")) if current else None
                )
                if revision not in (ROLLBACK_REVISION, QQ_REMOVED_REVISION):
                    raise RuntimeError(
                        "数据库尚不支持本次发布回退，请先升级至 add_agent_checkpoints 版本。"
                    )
                return
            conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public")
            config.attributes["connection"] = conn
            legacy = conn.scalar(text("SELECT to_regclass(current_schema()||'.schema_migrations')"))
            if not current and legacy:
                versions = conn.scalars(
                    text("SELECT version FROM schema_migrations ORDER BY version")
                ).all()
                if len(versions) > 5 or versions != list(range(1, len(versions) + 1)):
                    raise RuntimeError("无法识别旧版迁移记录。")
                validate_legacy(conn, len(versions))
                for v in range(len(versions) + 1, 6):
                    apply_legacy(conn, v)
                command.stamp(config, BASE)
            elif not current and structure(conn, conn.scalar(text("SELECT current_schema()"))):
                raise RuntimeError("无法确认已有数据库的版本。")
            command.upgrade(config, "head")
            if conn.scalar(text("SELECT version_num FROM alembic_version")) == BASE:
                validate_legacy(conn, 5)
    finally:
        engine.dispose()
