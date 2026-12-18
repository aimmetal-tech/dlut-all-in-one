from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Protocol

from sqlalchemy import text

from .types import Checkpoint

TTL = timedelta(minutes=15)


class CheckpointStore(Protocol):
    async def load(self, user_id: str, conversation_id: str) -> Checkpoint | None: ...

    async def save(self, checkpoint: Checkpoint) -> None: ...

    async def claim(self, checkpoint: Checkpoint) -> bool: ...

    async def delete(self, user_id: str, conversation_id: str) -> None: ...


class InMemoryCheckpointStore:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], tuple[int, dict, datetime]] = {}

    async def load(self, user_id, conversation_id):
        row = self.rows.get((user_id, conversation_id))
        if not row or row[2] <= datetime.now(UTC):
            return None
        # Round-trip through JSON so tests see exactly what a database would hold.
        return Checkpoint.from_dict(user_id, conversation_id, row[0], json.loads(json.dumps(row[1])))

    async def save(self, cp):
        self.rows[(cp.user_id, cp.conversation_id)] = (
            cp.revision,
            json.loads(json.dumps(cp.to_dict())),
            datetime.now(UTC) + TTL,
        )

    async def claim(self, cp):
        row = self.rows.get((cp.user_id, cp.conversation_id))
        pending = cp.pending
        if (
            row is None or pending is None or row[0] != cp.revision or row[2] <= datetime.now(UTC)
            or row[1].get("claimed") or row[1]["pending"]["interrupt"]["id"] != pending.interrupt.id
        ):
            return False
        row[1]["claimed"] = True
        return True

    async def delete(self, user_id, conversation_id):
        self.rows.pop((user_id, conversation_id), None)


class PostgresCheckpointStore:
    def __init__(self, db):
        self.db = db

    async def load(self, user_id, conversation_id):
        async with self.db.sessions() as tx:
            row = (
                await tx.execute(
                    text(
                        "SELECT revision, state FROM agent_checkpoints WHERE user_id=:u AND "
                        "conversation_id=:c AND expires_at>clock_timestamp()"
                    ),
                    {"u": user_id, "c": conversation_id},
                )
            ).first()
        if not row:
            return None
        state = row.state if isinstance(row.state, dict) else json.loads(row.state)
        return Checkpoint.from_dict(user_id, conversation_id, row.revision, state)

    async def save(self, cp):
        pending = cp.pending
        async with self.db.transaction() as tx:
            await tx.execute(
                text(
                    "INSERT INTO agent_checkpoints(user_id,conversation_id,interrupt_id,revision,kind,state,expires_at) "
                    "VALUES (:u,:c,:i,:r,:k,CAST(:s AS jsonb),clock_timestamp()+interval '15 minutes') "
                    "ON CONFLICT (user_id,conversation_id) DO UPDATE SET interrupt_id=excluded.interrupt_id,"
                    "revision=excluded.revision,kind=excluded.kind,state=excluded.state,"
                    "expires_at=excluded.expires_at,updated_at=clock_timestamp()"
                ),
                {
                    "u": cp.user_id,
                    "c": cp.conversation_id,
                    "i": pending.interrupt.id if pending else "",
                    "r": cp.revision,
                    "k": pending.interrupt.kind.value if pending else "none",
                    "s": json.dumps(cp.to_dict(), ensure_ascii=False),
                },
            )

    async def claim(self, cp):
        if cp.pending is None:
            return False
        async with self.db.transaction() as tx:
            return bool(await tx.scalar(text("""
                UPDATE agent_checkpoints p SET state=jsonb_set(state,'{claimed}','true'),updated_at=clock_timestamp()
                WHERE p.user_id=:u AND p.conversation_id=:c AND p.interrupt_id=:i AND p.revision=:r
                AND p.expires_at>clock_timestamp() AND NOT(p.state ? 'claimed')
                AND p.revision=coalesce((SELECT revision FROM conversations WHERE user_id=:u AND id=:c),0)
                RETURNING true
            """), {"u": cp.user_id, "c": cp.conversation_id, "i": cp.pending.interrupt.id, "r": cp.revision}))

    async def delete(self, user_id, conversation_id):
        async with self.db.transaction() as tx:
            await tx.execute(
                text("DELETE FROM agent_checkpoints WHERE user_id=:u AND conversation_id=:c"),
                {"u": user_id, "c": conversation_id},
            )
