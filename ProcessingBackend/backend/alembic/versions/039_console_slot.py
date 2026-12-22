"""Separate console reservations from both video slots without changing live rows."""

import sqlalchemy as sa

from alembic import op

revision = "039"
down_revision = "038"
branch_labels = depends_on = None

TABLE = "l4desk_remote_sessions"
LIVE = "state IN ('reserved', 'start_requested', 'active', 'stop_requested')"


def _replace(columns: list[str]) -> None:
    for channel in ("camera", "desktop"):
        name = f"l4desk_session_{channel}_uq"
        condition = sa.text(f"{LIVE} AND media_channel IN ('exclusive','{channel}')")
        op.drop_index(name, table_name=TABLE)
        op.create_index(
            name,
            TABLE,
            columns,
            unique=True,
            postgresql_where=condition,
            sqlite_where=condition,
        )


def upgrade() -> None:
    _replace(["terminal_id", "session_type"])


def downgrade() -> None:
    # Old uniqueness intentionally rejects downgrade while a concurrent pair exists.
    _replace(["terminal_id"])
