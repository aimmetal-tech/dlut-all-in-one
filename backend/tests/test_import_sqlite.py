import json
import os
import sqlite3
import struct
from contextlib import ExitStack, closing
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError

from app.db.database import Database, database_url
from app.db.import_sqlite import LegacyImportError, import_legacy, snapshot
from app.db.migrate import migrate
from app.modules.notices.embedding import DIMENSIONS, LEGACY_VERSION
from app.modules.notices.index import NoticeIndex

FILE = {"id": "file1", "name": "考试通知.pdf"}
KEY, BODY = "campus/123", "考试时间见附件。"
NAME = "notice-vectors-bge-m3"
# Captured from the previous release's notice chunker.
CHUNK_HASH = "1e0097c0d9c4b33109ec945a8ed2a847cacf8902445376d6493c53c25e3c3593"


@pytest.fixture
async def target():
    root_url = database_url(os.environ["TEST_DATABASE_URL"])
    root = create_engine(root_url)
    schema = "import_" + uuid4().hex
    with root.begin() as tx:
        tx.exec_driver_sql(f"CREATE SCHEMA {schema}")
    url = root_url.set(query={"options": "-csearch_path=" + schema + ",public"})
    dsn = url.render_as_string(hide_password=False)
    db = Database(dsn)
    try:
        migrate(dsn)
        yield db
    finally:
        await db.close()
        with root.begin() as tx:
            tx.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
        root.dispose()


@pytest.fixture
def legacy(tmp_path):
    source, backup = tmp_path / "old", tmp_path / "backup"
    source.mkdir()
    backup.mkdir()
    with ExitStack() as stack:

        def fixture(name, script):
            conn = stack.enter_context(closing(sqlite3.connect(source / (name + ".sqlite"))))
            conn.executescript("PRAGMA journal_mode=WAL;" + script)
            return conn

        accounts = fixture(
            "accounts",
            """
            CREATE TABLE users(id,username,salt,password_hash,admin);
            CREATE TABLE invites(id,digest,hint,issuer,created,expires,revoked,redeemed_by);
            CREATE TABLE sessions(digest,user_id,expires);
            INSERT INTO users VALUES ('u','demo','salt','hash',1);
            INSERT INTO invites VALUES ('i','test','hint','u',1,2,0,NULL);
            INSERT INTO sessions VALUES ('expired','u',0),('valid','u',9000000000000);
        """,
        )
        fixture(
            "conversations",
            """
            CREATE TABLE conversations(user_id,revision);
            CREATE TABLE turns(user_id,position,content);
            INSERT INTO conversations VALUES ('u',7);
            INSERT INTO turns VALUES ('u',4,'{"question":"旧问题","answer":"回复","sources":[]}');
        """,
        )
        fixture(
            "proactive",
            """
            CREATE TABLE profiles(user,level,major,preferences,year,term);
            INSERT INTO profiles VALUES ('u','本科','','','2024','old-timetable');
            CREATE TABLE follows(id,user,text,once_only,until_day,created);
            CREATE TABLE robots(bot,seen);
            CREATE TABLE bindings(user,bot,qq,version,enabled,since);
            CREATE TABLE queue(state);
            INSERT INTO follows VALUES('f','u','考试',1,'',1);
            INSERT INTO robots VALUES('12345',1);
            INSERT INTO bindings VALUES('u','12345','23456','v',0,1);
            INSERT INTO queue VALUES('sending');
        """,
        )
        notices = fixture(
            "notices",
            """
            CREATE TABLE notices(key,source,title,date,url,text,attachments,fetched,stale);
            CREATE TABLE feeds(source,checked,archived,partial,stale);
            CREATE TABLE notice_baselines(source);
            CREATE TABLE notice_events(state);
            INSERT INTO feeds VALUES('campus',1,1,0,0);
            INSERT INTO notice_baselines VALUES('campus');
        """,
        )
        notices.execute(
            "INSERT INTO notices VALUES(?,?,?,?,?,?,?,1,0)",
            (
                KEY,
                "campus",
                "考试安排",
                "2026-12-11",
                "https://jxyxbzzx.dlut.edu.cn/info/1389/123.htm",
                BODY,
                json.dumps([FILE], ensure_ascii=False),
            ),
        )
        notices.commit()
        vectors = fixture(
            NAME,
            """
            CREATE TABLE chunks(notice_key,chunk_index,content_hash,model_digest,chunk_text,vector);
        """,
        )
        vectors.execute(
            "INSERT INTO chunks VALUES(?,?,?,?,?,?)",
            (
                KEY,
                0,
                CHUNK_HASH,
                LEGACY_VERSION,
                BODY + "\n考试通知.pdf",
                struct.pack(f"<{DIMENSIONS}f", *([0.03125] * DIMENSIONS)),
            ),
        )
        vectors.commit()
        snapshot(source, backup)
        yield source, backup, accounts


async def test_import_preserves_accounts_turns_and_matching_vectors(target, legacy):
    source, backup, accounts = legacy
    with pytest.raises(LegacyImportError):
        snapshot(source, backup)
    assert (backup / "accounts.sqlite-wal").is_file()
    assert await import_legacy(target, backup) == {
        "users": 1,
        "conversations": 1,
        "turns": 1,
        "articles": 1,
        "reused": 1,
    }
    assert accounts.execute("SELECT count(*) FROM sessions").fetchone()[0] == 2
    async with target.sessions() as tx:
        assert await tx.scalar(text("SELECT count(*) FROM sessions")) == 1
        assert (await tx.execute(text("SELECT synced,term FROM profiles"))).one() == (0, None)
        assert (
            await tx.scalar(text("SELECT content->>'answer' FROM turns WHERE conversation_id='default'"))
            == "回复"
        )
        assert await tx.scalar(text("SELECT revision FROM conversations WHERE id='default'")) == 7
        assert await tx.scalar(text("SELECT to_regclass(current_schema()||'.bindings')")) is None
        assert await tx.scalar(text("SELECT silent FROM notice_versions")) == 1
        assert await tx.scalar(text("SELECT model FROM passages")) == LEGACY_VERSION
        assert await tx.scalar(text("SELECT count(*) FROM jobs WHERE task='vectors'")) == 0
    index = NoticeIndex(target)
    fresh = [{**FILE, "url": "https://jxyxbzzx.dlut.edu.cn/system/_content/download.jsp?wbfileid=file1"}]
    await index.save(KEY, BODY, fresh)
    await index.save(KEY, BODY, fresh)
    async with target.sessions() as tx:
        assert await tx.scalar(text("SELECT count(*) FROM notice_versions")) == 1
        assert await tx.scalar(text("SELECT count(*) FROM jobs WHERE task='archive'")) == 1
    with pytest.raises(LegacyImportError, match="非空"):
        await import_legacy(target, backup)


async def test_import_rolls_back_and_leaves_unmatched_vectors_for_worker(target, legacy):
    _, backup, _ = legacy
    with closing(sqlite3.connect(backup / "conversations.sqlite")) as chat:
        chat.executescript("UPDATE turns SET content='bad-json'")
        with pytest.raises(DBAPIError):
            await import_legacy(target, backup)
        async with target.sessions() as tx:
            assert await tx.scalar(text("SELECT count(*) FROM users")) == 0
        chat.executescript("UPDATE turns SET content='{}'")
    with closing(sqlite3.connect(backup / (NAME + ".sqlite"))) as vectors:
        vectors.executescript("UPDATE chunks SET content_hash='wrong'")
    assert (await import_legacy(target, backup))["reused"] == 0
    async with target.sessions() as tx:
        assert await tx.scalar(text("SELECT count(*) FROM jobs WHERE task='vectors'")) == 1
