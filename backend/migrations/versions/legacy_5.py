"""Reproduce the shipped 1–5 DDL and keep the old migration ledger for rollback."""

from alembic import op

from app.db.migrate import apply_legacy

revision = "legacy_5"
down_revision = None


def upgrade():
    op.execute(
        "CREATE TABLE schema_migrations(version integer PRIMARY KEY, applied timestamptz DEFAULT now())"
    )
    for version in range(1, 6):
        apply_legacy(op.get_bind(), version)


def downgrade():
    raise RuntimeError("初始结构保留以便旧版本回退。")
