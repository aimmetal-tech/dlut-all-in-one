"""Persist human-in-the-loop checkpoints for the Python agent runtime."""

from alembic import op

revision = "add_agent_checkpoints"
down_revision = "remove_wiki"


def upgrade():
    op.execute(
        """
        CREATE TABLE agent_checkpoints (
          user_id text NOT NULL,
          conversation_id text NOT NULL,
          interrupt_id text NOT NULL,
          revision integer NOT NULL,
          kind text NOT NULL,
          state jsonb NOT NULL,
          expires_at timestamptz NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (user_id, conversation_id)
        );
        CREATE INDEX agent_checkpoints_expiry ON agent_checkpoints(expires_at);
        """
    )


def downgrade():
    op.execute("DROP TABLE IF EXISTS agent_checkpoints")
