"""Retire QQ bot accounts, messages, receipts and channel settings."""

from alembic import op

revision = "remove_qq"
down_revision = "add_agent_checkpoints"


def upgrade():
    op.execute(
        """
        DELETE FROM proposals WHERE channel = 'qq';
        DELETE FROM commands WHERE token LIKE 'qq:%';
        UPDATE follows SET policy = (policy::jsonb - 'qq')::text WHERE policy::jsonb ? 'qq';
        UPDATE agenda_queue SET state = 'unknown', reason = '机器人渠道已停用'
          WHERE state = 'sending';
        UPDATE evaluations SET mode = '站内' WHERE mode IN ('QQ', 'QQ 未启用', '仅站内');
        ALTER TABLE agenda_queue DROP COLUMN binding, DROP COLUMN batch;
        DROP TABLE deliveries, messages, incoming, bindings, robots;
        """
    )


def downgrade():
    op.execute(
        """
        CREATE TABLE robots (bot text PRIMARY KEY, seen bigint);
        CREATE TABLE bindings (
          "user" text PRIMARY KEY, bot text, qq text UNIQUE, version text UNIQUE,
          enabled bigint, since bigint
        );
        CREATE TABLE messages (
          id text PRIMARY KEY, "user" text, bot text, qq text, question text, refs text,
          message text, state text, stamp bigint, public_answer text,
          send_order bigint GENERATED ALWAYS AS IDENTITY, UNIQUE(bot,qq,message)
        );
        CREATE INDEX pending_messages ON messages("user",stamp DESC);
        CREATE TABLE incoming (bot text, qq text, message text, PRIMARY KEY(bot,qq,message));
        CREATE TABLE deliveries (
          "user" text, plan text, batch text, state text, claimed bigint, received bigint,
          PRIMARY KEY(plan,batch)
        );
        ALTER TABLE bindings ADD COLUMN chat_epoch bigint NOT NULL DEFAULT 0;
        ALTER TABLE agenda_queue ADD COLUMN binding text, ADD COLUMN batch text;
        """
    )
