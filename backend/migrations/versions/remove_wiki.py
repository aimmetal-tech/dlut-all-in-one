"""Drop retired LLM Wiki rule tables and pending wiki jobs."""

from alembic import op

revision = "remove_wiki"
down_revision = "legacy_5"


def upgrade():
    op.execute("DELETE FROM jobs WHERE task = 'wiki'")
    op.execute("DROP TABLE IF EXISTS wiki_sources")
    op.execute("DROP TABLE IF EXISTS wiki_rules")


def downgrade():
    op.execute(
        """
        CREATE TABLE wiki_rules (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, topic text NOT NULL, subject text NOT NULL,
          scope text NOT NULL, rule text NOT NULL, start_day text, end_day text, evidence jsonb NOT NULL,
          state text NOT NULL, created bigint NOT NULL, terms text[] NOT NULL, hash text UNIQUE NOT NULL
        );
        CREATE INDEX wiki_terms ON wiki_rules USING gin(terms);
        CREATE TABLE wiki_sources (
          rule_id bigint REFERENCES wiki_rules, key text, version bigint REFERENCES notice_versions,
          PRIMARY KEY(rule_id,key,version)
        );
        CREATE INDEX wiki_dependencies ON wiki_sources(key,version);
        """
    )
