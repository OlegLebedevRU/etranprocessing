"""Per-device chat history, deduplication and actual model usage."""

import sqlalchemy as sa

from alembic import op

revision = "040"
down_revision = "039"
branch_labels = depends_on = None

TABLE = "ai_assistant_turns"


def upgrade() -> None:
    op.create_table(
        TABLE,
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("thread", sa.Uuid(), nullable=False),
        sa.Column("org_id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("classic", sa.Boolean(), nullable=False),
        sa.Column("terminal_id", sa.Integer(), nullable=False),
        sa.Column("device_id", sa.Integer(), nullable=False),
        sa.Column("sn", sa.String(255), nullable=False),
        sa.Column("started", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("model", sa.String(255), nullable=False),
        sa.Column("usage", sa.JSON(), nullable=False),
        sa.Column("actions", sa.JSON(), nullable=False),
    )
    op.create_index(
        "ix_ai_owner", TABLE, ["org_id", "user_id", "terminal_id", "started"]
    )
    op.create_index("ix_ai_started", TABLE, ["started"])


def downgrade() -> None:
    op.drop_table(TABLE)
