"""Import a stopped SQLite instance from a snapshot into an empty PostgreSQL database."""

import json
import math
import os
import shutil
import sqlite3
import stat
import struct
from contextlib import ExitStack
from pathlib import Path
from time import time

from sqlalchemy import text

from app.db.database import Database
from app.modules.notices.embedding import DIMENSIONS, LEGACY_VERSION
from app.modules.notices.feed import SOURCES, notice_path
from app.modules.notices.index import WECHAT, NoticeIndex


class LegacyImportError(Exception):
    pass


def snapshot(source: Path, destination: Path):
    if any(destination.iterdir()):
        raise LegacyImportError("快照卷必须为空")
    shutil.copytree(source, destination, dirs_exist_ok=True, symlinks=True)


def _open(folder: Path, name: str, stack: ExitStack):
    path = folder / (name + ".sqlite")
    if not stat.S_ISREG(path.lstat().st_mode):
        raise LegacyImportError("旧库不是普通文件")
    source = sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)
    stack.callback(source.close)
    source.row_factory = sqlite3.Row
    source.executescript("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF")
    if source.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise LegacyImportError("旧库校验失败")
    return source


async def _copy(tx, source, table: str, columns: str, *, where: str = "", params=()):
    fields = tuple(columns.split())
    names = ",".join(f'"{field}"' for field in fields)
    values = ",".join(
        "CAST(:content AS jsonb)" if field == "content" else ":" + field for field in fields
    )
    target = text(f'INSERT INTO "{table}" ({names}) VALUES ({values})')
    count = 0
    for row in source.execute(f'SELECT {names} FROM "{table}" {where}', params):
        await tx.execute(target, dict(row))
        count += 1
    if await tx.scalar(text(f'SELECT count(*) FROM "{table}"')) != count:
        raise LegacyImportError("导入行数与原库不符")
    return count


async def _articles(tx, source, index: NoticeIndex):
    for feed in source.execute("""
        SELECT f.*, EXISTS(SELECT 1 FROM notice_baselines b WHERE b.source=f.source) AS baseline FROM feeds f
    """):
        await tx.execute(
            text("""
            INSERT INTO feeds(source,checked,archived,partial,stale,baseline)
            VALUES(:source,:checked,:archived,:partial,:stale,:baseline)
        """),
            {**dict(feed), **{key: bool(feed[key]) for key in ("partial", "stale", "baseline")}},
        )
    count = 0
    for row in source.execute(
        "SELECT key,source,title,date,url,text,attachments,fetched,stale FROM notices"
    ):
        shared = WECHAT.fullmatch(row["url"])
        if row["source"] not in SOURCES or not (
            notice_path(row["url"]) == "/notices/" + row["key"]
            or (shared and row["key"] == "wechat/" + shared[1])
        ):
            raise LegacyImportError("旧通知地址无效")
        files = [{"id": item["id"], "name": item["name"]} for item in json.loads(row["attachments"])]
        await tx.execute(
            text("""
            INSERT INTO notices(key,source,title,date,url,live) VALUES(:key,:source,:title,:date,:url,false)
        """),
            dict(row),
        )
        await index.save_in(tx, row["key"], row["text"], files)
        await tx.execute(
            text("UPDATE notices SET fetched=:fetched,stale=:stale WHERE key=:key"),
            {
                "key": row["key"],
                "fetched": None if files else row["fetched"],
                "stale": bool(row["stale"]),
            },
        )
        count += 1
    if await tx.scalar(text("SELECT count(*) FROM notice_versions WHERE silent=1")) != count:
        raise LegacyImportError("通知基线行数不符")
    return count


async def _vectors(tx, source):
    reused = 0
    vector_type = struct.Struct(f"<{DIMENSIONS}f")
    for row in source.execute("SELECT * FROM chunks"):
        raw = row["vector"]
        if (
            row["model_digest"] != LEGACY_VERSION
            or not isinstance(raw, bytes)
            or len(raw) != vector_type.size
        ):
            continue
        values = vector_type.unpack(raw)
        if not all(map(math.isfinite, values)):
            continue
        results = await tx.execute(
            text("""
            UPDATE passages p SET model=:model,embedding=CAST(:vector AS vector)
            FROM notices n WHERE p.key=n.key AND p.version=n.version AND p.key=:key
            AND p.part='body' AND p.position=:position AND p.hash=:hash AND p.body=:body
            AND p.embedding IS NULL RETURNING p.key
        """),
            {
                "model": LEGACY_VERSION,
                "vector": json.dumps(values, separators=(",", ":")),
                "key": row["notice_key"],
                "position": row["chunk_index"],
                "hash": row["content_hash"],
                "body": row["chunk_text"],
            },
        )
        reused += len(results.all())
    await tx.execute(
        text("""
        DELETE FROM jobs j WHERE task='vectors' AND NOT EXISTS(
          SELECT 1 FROM passages p WHERE p.key=j.key AND p.version=j.version AND p.embedding IS NULL)
    """)
    )
    return reused


async def import_legacy(db: Database, folder: Path):
    with ExitStack() as stack:
        accounts, chat, assistant, notices, vectors = (
            _open(folder, name, stack)
            for name in ("accounts", "conversations", "proactive", "notices", "notice-vectors-bge-m3")
        )
        if notices.execute("SELECT 1 FROM notice_events WHERE state='pending' LIMIT 1").fetchone():
            raise LegacyImportError("旧库存在未处理的通知事件")
        async with db.transaction() as tx:
            await tx.execute(text("SELECT pg_advisory_xact_lock(12092158)"))
            if not await tx.scalar(text("SELECT 1 FROM alembic_version WHERE version_num='remove_qq'")):
                raise LegacyImportError("目标库尚未完成迁移")
            if await tx.scalar(
                text("""
                SELECT 1 FROM users UNION ALL SELECT 1 FROM invites UNION ALL SELECT 1 FROM sessions
                UNION ALL SELECT 1 FROM notices UNION ALL SELECT 1 FROM conversations
                UNION ALL SELECT 1 FROM profiles UNION ALL SELECT 1 FROM follows
                UNION ALL SELECT 1 FROM feeds UNION ALL SELECT 1 FROM notice_versions LIMIT 1
            """)
            ):
                raise LegacyImportError("目标库非空")
            users = await _copy(tx, accounts, "users", "id username salt password_hash admin")
            if users and not await tx.scalar(text("SELECT 1 FROM users WHERE admin=1")):
                raise LegacyImportError("旧库没有管理员")
            await _copy(
                tx, accounts, "invites", "id digest hint issuer created expires revoked redeemed_by"
            )
            await _copy(
                tx,
                accounts,
                "sessions",
                "digest user_id expires",
                where="WHERE expires>?",
                params=(int(time() * 1000),),
            )
            conversations = await _copy(tx, chat, "conversations", "user_id revision")
            turns = await _copy(tx, chat, "turns", "user_id position content")
            await _copy(tx, assistant, "profiles", "user level major preferences year")
            await _copy(tx, assistant, "follows", "id user text once_only until_day created")
            articles = await _articles(tx, notices, NoticeIndex(db))
            reused = await _vectors(tx, vectors)
            return {
                "users": users,
                "conversations": conversations,
                "turns": turns,
                "articles": articles,
                "reused": reused,
            }


async def import_command():
    base = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local" / "share")
    destination = base / "DLUT-DevZone-AIO"
    db = Database()
    try:
        snapshot(Path("/legacy"), destination)
        if (destination / "accounts.sqlite").exists():
            counts = await import_legacy(db, destination)
            print(json.dumps({"event": "sqlite_import", **counts}, separators=(",", ":")))
    except Exception:  # noqa: BLE001 - SQL and SQLite errors may include legacy data
        raise SystemExit("旧库备份或导入失败，请检查旧库、待处理通知和目标库。") from None
    finally:
        await db.close()
