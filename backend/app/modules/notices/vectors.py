import hashlib
import json
from dataclasses import dataclass

from sqlalchemy import text

from app.db.database import Database

from .bm25 import terms_for
from .embedding import DIMENSIONS, Embedder
from .feed import source_label
from .jobs import Job

SIZE, OVERLAP, BATCH = 500, 60, 8
# Keep passage hashes compatible with older archives. The model column versions the vectors.
FORMAT = f"BAAI/bge-m3:{DIMENSIONS}:{SIZE}:{OVERLAP}:notice-v1"


def embedding_input(key: str, source: str, title: str, part: str, location: str, body: str):
    if key.startswith("wechat/"):
        return title
    prefix = "" if part == "body" else location + " "
    return f"{source_label(source)} · {title}\n{prefix}{body}"


@dataclass(frozen=True)
class Passage:
    body: str
    location: str
    hash: str | None = None


def chunks(article: dict) -> list[Passage]:
    key, source, title = article["key"], article["source"], article["title"]
    content = (
        title
        if key.startswith("wechat/")
        else (
            "\n".join(
                value
                for value in (article["text"], *(a["name"] for a in article["attachments"]))
                if value
            )
            or title
        )
    )
    # The existing vectors count UTF-16 units when choosing offsets and hashing passages.
    units = content.encode("utf-16-le")
    passages: list[Passage] = []
    start = 0
    while start < len(units):
        end = min(len(units), start + SIZE * 2)
        if end < len(units):
            boundary = end - 2
            while boundary > start + SIZE and units[boundary : boundary + 2] != b"\n\x00":
                boundary -= 2
            if boundary > start + SIZE:
                end = boundary + 2
            if 0xD8 <= units[end - 1] <= 0xDB:
                end -= 2
        body = units[start:end].decode("utf-16-le").strip()
        value = embedding_input(key, source, title, "body", "正文", body)
        digest = hashlib.sha256(f"{FORMAT}\0{key}\0{len(passages)}\0{value}".encode()).hexdigest()
        passages.append(Passage(body, "正文", digest))
        if end == len(units):
            break
        start = end - OVERLAP * 2
        if 0xDC <= units[start + 1] <= 0xDF:
            start -= 2
    return passages


async def write_passages(tx, key: str, version: int, part: str, pieces: list[Passage]):
    for position, piece in enumerate(pieces):
        encoded = json.dumps(
            [FORMAT, key, part, position, piece.body], ensure_ascii=False, separators=(",", ":")
        )
        digest = piece.hash or hashlib.sha256(encoded.encode()).hexdigest()
        await tx.execute(
            text("""
            INSERT INTO passages(key,version,part,position,body,location,terms,hash)
            VALUES(:key,:version,:part,:position,:body,:location,:terms,:hash)
            ON CONFLICT DO NOTHING
        """),
            {
                "key": key,
                "version": version,
                "part": part,
                "position": position,
                "body": piece.body,
                "location": piece.location,
                "terms": terms_for(piece.body),
                "hash": digest,
            },
        )


async def enqueue_stale_vectors(db: Database, model: str):
    async with db.transaction() as tx:
        await tx.execute(
            text("""
            INSERT INTO jobs(task,key,version,priority)
            SELECT 'vectors',n.key,n.version,0 FROM notices n
            WHERE NOT n.stale AND EXISTS(
              SELECT 1 FROM passages p WHERE p.key=n.key AND p.version=n.version
              AND (p.model IS DISTINCT FROM :model OR p.embedding IS NULL)
            )
            ON CONFLICT(task,key) DO NOTHING
            """),
            {"model": model},
        )


async def sync_vectors(db: Database, client: Embedder, job: Job):
    context = {
        "key": job.key,
        "version": job.version,
        "model": client.version,
        "lease": job.lease,
        "job": job.id,
        "limit": BATCH,
    }
    async with db.transaction() as tx:
        await tx.execute(
            text("""
            UPDATE passages p SET model=:model,embedding=old.embedding FROM passages old,notices n
            WHERE p.key=:key AND p.version=:version AND n.key=p.key AND n.version=p.version AND NOT n.stale
            AND p.hash=old.hash AND old.embedding IS NOT NULL AND old.model=:model
            AND (p.model IS DISTINCT FROM :model OR p.embedding IS NULL)
            AND EXISTS(SELECT 1 FROM jobs WHERE id=:job AND lease=:lease)
        """),
            context,
        )
    while True:
        async with db.sessions() as tx:
            rows = (
                await tx.execute(
                    text("""
                SELECT p.part,p.position,p.body,p.location,n.title,n.source FROM passages p
                JOIN notices n USING(key,version)
                WHERE p.key=:key AND p.version=:version AND NOT n.stale
                AND (p.model IS DISTINCT FROM :model OR p.embedding IS NULL)
                AND EXISTS(SELECT 1 FROM jobs WHERE id=:job AND lease=:lease)
                ORDER BY p.part,p.position LIMIT :limit
            """),
                    context,
                )
            ).all()
        if not rows:
            return
        vectors = await client.embed(
            [
                embedding_input(job.key, row.source, row.title, row.part, row.location, row.body)
                for row in rows
            ]
        )
        async with db.transaction() as tx:
            for row, vector in zip(rows, vectors, strict=True):
                await tx.execute(
                    text("""
                    UPDATE passages SET model=:model,embedding=CAST(:vector AS vector)
                    WHERE key=:key AND version=:version AND part=:part AND position=:position
                    AND EXISTS(SELECT 1 FROM notices WHERE key=:key AND version=:version AND NOT stale)
                    AND EXISTS(SELECT 1 FROM jobs WHERE id=:job AND lease=:lease)
                """),
                    {
                        **context,
                        "part": row.part,
                        "position": row.position,
                        "vector": json.dumps(list(vector), separators=(",", ":")),
                    },
                )
