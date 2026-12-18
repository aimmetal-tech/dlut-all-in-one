"""Restore the frozen public v2 corpus for v3 evaluation, without school sessions."""

import asyncio
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from sqlalchemy import text

from app.db.database import database_url
from app.db.import_sqlite import _vectors
from app.modules.notices.embedding import LEGACY_VERSION, VERSION, Embedder, ollama_base_url
from app.modules.notices.index import NoticeIndex

from .common import fingerprint, report, scratch
from .retrieval import save_snapshot

V2_PUBLIC_DIGEST = "f40a5a26637265ffa03f9fda6532ac186515192d916704cc9c41f82abac00be6"
PASSAGES = 2424


def require_local_database():
    if not os.getenv("TEST_DATABASE_URL"):
        raise SystemExit("请为基线评测配置独立的 TEST_DATABASE_URL。")
    url = database_url(os.environ["TEST_DATABASE_URL"])
    if url.host not in {"127.0.0.1", "::1", "localhost"}:
        raise SystemExit("基线评测需要本机 PostgreSQL。")


async def require_scratch(tx):
    local = await tx.scalar(text("SELECT to_regclass(current_schema() || '.notices') IS NOT NULL"))
    empty = await tx.scalar(text("SELECT NOT EXISTS (SELECT 1 FROM notices)")) if local else False
    if not empty:
        raise ValueError("评测必须写入独立的空评测 schema。")


async def restore(db, path, *, bge):
    payload = json.loads(path.read_text(encoding="utf-8"))
    data = payload["data"]
    if fingerprint(data) != payload["hash"]:
        raise ValueError("公开快照摘要不匹配")
    articles = [
        {
            **{field: row[field] for field in ("key", "source", "title", "date", "url", "text")},
            "attachments": [{"id": file["id"], "name": file["name"]} for file in row["attachments"]],
        }
        for row in sorted(data["docs"], key=lambda row: (row["date"], row["key"]), reverse=True)
    ]
    if fingerprint(articles) != V2_PUBLIC_DIGEST:
        raise ValueError("快照正文与 baseline-v2 冻结语料不一致")
    model = LEGACY_VERSION if bge else VERSION
    if len(data["parts"]) != PASSAGES or any(
        part["model"] != model or not part["embedding"] for part in data["parts"]
    ):
        raise ValueError("公开快照的向量与所选评测配置不一致")
    async with db.transaction() as tx:
        await require_scratch(tx)
        await tx.execute(
            text(
                "INSERT INTO notices SELECT * FROM json_populate_recordset(NULL::notices,CAST(:rows AS json))"
            ),
            {"rows": json.dumps(data["docs"], ensure_ascii=False)},
        )
        await tx.execute(
            text("""
            INSERT INTO notice_versions(id,key,hash,observed,kind,silent,snapshot)
              OVERRIDING SYSTEM VALUE
            SELECT version,key,'sample',0,'new',1,'{}'::jsonb FROM notices
        """)
        )
        for i in range(0, len(data["parts"]), 100):
            await tx.execute(
                text(
                    "INSERT INTO passages SELECT * FROM json_populate_recordset(NULL::passages,CAST(:rows AS json))"
                ),
                {"rows": json.dumps(data["parts"][i : i + 100], ensure_ascii=False)},
            )
    return payload["hash"]


def readonly(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    return closing(db)


async def create_snapshot(legacy, output, *, bge=False):
    """Copy exactly the vectorDocuments() slice checked by the V2 benchmark."""
    require_local_database()
    if output.exists():
        raise FileExistsError(output)
    async with scratch("baseline_corpus") as db:
        index = NoticeIndex(db)
        with readonly(legacy / "notices.sqlite") as source:
            articles = source.execute("""
                SELECT key,source,title,date,url,text,attachments FROM notices
                WHERE (stale=0 AND fetched IS NOT NULL) OR key LIKE 'wechat/%'
                ORDER BY date DESC,key DESC
            """).fetchall()
        if len(articles) != 1048:
            raise ValueError(f"V2 冻结正文应有 1048 篇，实际有 {len(articles)} 篇")
        async with db.transaction() as tx:
            await require_scratch(tx)
            for row in articles:
                await tx.execute(
                    text("""
                    INSERT INTO notices(key,source,title,date,url,live)
                    VALUES(:key,:source,:title,:date,:url,false)
                """),
                    dict(row),
                )
                await index.save_in(tx, row["key"], row["text"], json.loads(row["attachments"]))
            if bge:
                with readonly(legacy / "notice-vectors-bge-m3.sqlite") as vectors:
                    report({"reusedBgeVectors": await _vectors(tx, vectors)})
            parts = (
                (
                    await tx.execute(
                        text("""
                SELECT key,version,part,position,body FROM passages
                WHERE embedding IS NULL ORDER BY key,part,position
            """)
                    )
                )
                .mappings()
                .all()
            )
        if bge and parts:
            raise ValueError(f"有 {len(parts)} 段不能复用已验证 BGE 向量")
        embedder = Embedder(ollama_base_url())
        for i in range(0, len(parts), 8):
            batch = parts[i : i + 8]
            encoded = await embedder.embed([p["body"] for p in batch])
            async with db.transaction() as tx:
                await tx.execute(
                    text("""
                    UPDATE passages SET model=:model,embedding=CAST(:vector AS vector)
                    WHERE key=:key AND version=:version AND part=:part AND position=:position
                    """),
                    [
                        {**p, "model": embedder.version, "vector": json.dumps(v.tolist())}
                        for p, v in zip(batch, encoded, strict=True)
                    ],
                )
            if i % 256 == 0:
                report({"embedded": i + len(batch), "total": len(parts)})
        os.environ["NOTICE_MODEL_PROVIDER"] = "siliconflow" if bge else "ollama"
        await save_snapshot(db, output)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--bge", action="store_true")
    args = parser.parse_args()
    asyncio.run(create_snapshot(args.source, args.output, bge=args.bge))
