"""Reserve the two media slots independently. Legacy and console occupy both."""

import sqlalchemy as sa

from alembic import op

revision = "038"
down_revision = "037"
branch_labels = depends_on = None

TABLE = "l4desk_remote_sessions"
LIVE = "state IN ('reserved', 'start_requested', 'active', 'stop_requested')"


def reservation(name: str, condition: str) -> None:
    op.create_index(
        f"l4desk_session_{name}_uq",
        TABLE,
        ["terminal_id"],
        unique=True,
        postgresql_where=sa.text(condition),
        sqlite_where=sa.text(condition),
    )


def upgrade() -> None:
    op.add_column(
        TABLE,
        sa.Column(
            "media_channel", sa.String(12), nullable=False, server_default="exclusive"
        ),
    )
    op.add_column(TABLE, sa.Column("provider_lease_id", sa.String(36)))
    op.create_check_constraint(
        "l4desk_session_channel_ck",
        TABLE,
        "media_channel = 'exclusive' OR (session_type = 'video' AND media_channel IN ('camera','desktop') AND provider_lease_id IS NOT NULL)",
    )
    for channel in ("camera", "desktop"):
        reservation(channel, f"{LIVE} AND media_channel IN ('exclusive','{channel}')")
    op.drop_index("l4desk_session_reservation_uq", table_name=TABLE)


def downgrade() -> None:
    # Creation fails safely if a pair is still active.
    reservation("reservation", LIVE)
    for channel in ("camera", "desktop"):
        op.drop_index(f"l4desk_session_{channel}_uq", table_name=TABLE)
    op.drop_constraint("l4desk_session_channel_ck", TABLE, type_="check")
    op.drop_column(TABLE, "provider_lease_id")
    op.drop_column(TABLE, "media_channel")
